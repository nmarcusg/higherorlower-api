import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { seedSyntheticFixtures } from '../prisma/seed';
import { hashToken } from '../src/middleware/game-auth';
import { createRoom, joinRoom, leaveRoom, recordDisconnect, markDisconnectForfeit, startRoom } from '../src/rooms/service';
import { createSpectator } from '../src/rooms/spectators';
import { transferLobbyHost } from '../src/rooms/postmatch';

describe.skipIf(!process.env.DATABASE_URL)('spectator and disconnect persistence', () => {
  let prisma: PrismaClient;
  const ids: string[] = [];
  beforeAll(async () => { prisma = new PrismaClient(); await seedSyntheticFixtures(prisma); });
  afterAll(async () => { await prisma.gameSession.deleteMany({ where: { id: { in: ids } } }); await prisma.$disconnect(); });

  it('keeps spectators separate from capacity and player actions', async () => {
    const host = await createRoom(prisma, { playsetId: 'system-movies', nickname: 'Host', mode: 'PVP_SPEED' }, 7);
    ids.push(host.sessionId);
    const guest = await joinRoom(prisma, { code: host.roomCode, nickname: 'Guest' }, 7);
    const spectator = await createSpectator(prisma, { code: host.roomCode, nickname: 'Viewer' }, 7);
    expect(spectator.state.you.role).toBe('SPECTATOR');
    expect(spectator.state.capacity.current).toBe(2);
    expect(spectator.state.players.map((p) => p.role)).toEqual(['PLAYER', 'PLAYER', 'SPECTATOR']);
    await prisma.gameSession.update({ where: { id: host.sessionId }, data: { status: 'RUNNING' } });
    const runningView = await createSpectator(prisma, { code: host.roomCode, nickname: 'Viewer 2' }, 7);
    expect(runningView.state.capacity.current).toBe(2);
    expect(await prisma.gameResult.findFirstOrThrow({ where: { sessionId: host.sessionId, actorId: guest.state.you.actorId } })).toMatchObject({ role: 'PLAYER' });
  });

  it('does not count spectators toward the minimum player count', async () => {
    const host = await createRoom(prisma, { playsetId: 'system-movies', nickname: 'Solo Host', mode: 'PVP_SPEED' }, 7);
    ids.push(host.sessionId);
    await createSpectator(prisma, { code: host.roomCode, nickname: 'Viewer' }, 7);
    await expect(startRoom(prisma, host.sessionId, hashToken(host.gameToken)))
      .rejects.toMatchObject({ code: 'ROOM_NOT_ENOUGH_PLAYERS' });
  });

  it('transfers an absent lobby host to the earliest connected player and lets a leaving host preserve the lobby', async () => {
    const room = await createRoom(prisma, { playsetId: 'system-movies', nickname: 'Host', mode: 'PVP_SPEED' }, 7);
    ids.push(room.sessionId);
    const guest = await joinRoom(prisma, { code: room.roomCode, nickname: 'Guest' }, 7);
    const spectator = await createSpectator(prisma, { code: room.roomCode, nickname: 'Viewer' }, 7);
    expect(await transferLobbyHost(prisma, room.sessionId, new Set([spectator.state.you.actorId]))).toBeNull();
    expect(await transferLobbyHost(prisma, room.sessionId, new Set([guest.state.you.actorId]))).toBe(guest.state.you.actorId);

    const room2 = await createRoom(prisma, { playsetId: 'system-movies', nickname: 'Host 2', mode: 'PVP_SPEED' }, 7);
    ids.push(room2.sessionId);
    const guest2 = await joinRoom(prisma, { code: room2.roomCode, nickname: 'Guest 2' }, 7);
    expect(await leaveRoom(prisma, room2.sessionId, hashToken(room2.gameToken))).toMatchObject({ roomStatus: 'LOBBY', isHost: true });
    expect(await prisma.gameSession.findUniqueOrThrow({ where: { id: room2.sessionId } })).toMatchObject({ status: 'LOBBY', hostActorId: room2.state.you.actorId });
    expect(await transferLobbyHost(prisma, room2.sessionId, new Set([guest2.state.you.actorId]))).toBe(guest2.state.you.actorId);
  });

  it('counts disconnects only while a player is active in a running room and preserves forfeiter access', async () => {
    const host = await createRoom(prisma, { playsetId: 'system-movies', nickname: 'Host', mode: 'PVP_SPEED' }, 7);
    ids.push(host.sessionId);
    const spectator = await createSpectator(prisma, { code: host.roomCode, nickname: 'Viewer' }, 7);
    expect(await recordDisconnect(prisma, host.sessionId, host.state.you.actorId)).toBeNull();
    await prisma.gameSession.update({ where: { id: host.sessionId }, data: { status: 'RUNNING' } });
    expect(await recordDisconnect(prisma, host.sessionId, spectator.state.you.actorId)).toBeNull();
    expect(await recordDisconnect(prisma, host.sessionId, host.state.you.actorId)).toBe(1);
    expect(await recordDisconnect(prisma, host.sessionId, host.state.you.actorId)).toBe(2);
    expect(await recordDisconnect(prisma, host.sessionId, host.state.you.actorId)).toBe(3);
    expect(await markDisconnectForfeit(prisma, host.sessionId, host.state.you.actorId)).toBe(true);
    expect(await recordDisconnect(prisma, host.sessionId, host.state.you.actorId)).toBeNull();
    const forfeiter = await prisma.gameResult.findFirstOrThrow({ where: { sessionId: host.sessionId, actorId: host.state.you.actorId } });
    expect(forfeiter).toMatchObject({ status: 'ACTIVE', eliminated: true, eliminationReason: 'DISCONNECT_FORFEIT', disconnectCount: 3 });
  });
});
