import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { hashToken } from '../src/middleware/game-auth';
import { createRoom, joinRoom, startRoom } from '../src/rooms/service';

const hasDb = Boolean(process.env.DATABASE_URL);

function itemRows(prefix: string, values: number[]) {
  return values.map((value, index) => ({
    name: `${prefix} ${value}`,
    value,
    displayValue: String(value),
    sourceLabel: 'start-boundary-test',
    sortOrder: index,
  }));
}

describe.skipIf(!hasDb)('room start content boundary', () => {
  let prisma: PrismaClient;
  const playsetIds: string[] = [];
  const sessionIds: string[] = [];

  beforeAll(() => {
    prisma = new PrismaClient();
  });

  afterAll(async () => {
    if (sessionIds.length > 0) {
      await prisma.gameResult.deleteMany({ where: { sessionId: { in: sessionIds } } });
      await prisma.gameSession.deleteMany({ where: { id: { in: sessionIds } } });
    }
    if (playsetIds.length > 0) {
      await prisma.playset.deleteMany({ where: { id: { in: playsetIds } } });
    }
    await prisma.$disconnect();
  });

  async function seedSet(): Promise<string> {
    const id = `start-${randomUUID()}`;
    playsetIds.push(id);
    await prisma.playset.create({
      data: {
        id,
        title: 'Start Boundary v1',
        description: 'Start boundary test set.',
        metricName: 'Metric',
        metricUnit: 'u',
        visibility: 'UNLISTED',
        status: 'PUBLISHED',
        revision: 1,
        items: { create: itemRows('Old', [10, 20, 30, 40, 50]) },
      },
    });
    return id;
  }

  async function updateSet(id: string, title: string, prefix: string, values: number[]) {
    await prisma.$transaction(async (tx) => {
      await tx.playset.update({
        where: { id },
        data: { title, revision: { increment: 1 } },
      });
      await tx.playsetItem.deleteMany({ where: { playsetId: id } });
      await tx.playsetItem.createMany({
        data: itemRows(prefix, values).map((item) => ({ ...item, playsetId: id })),
      });
    });
  }

  async function lobby(playsetId: string) {
    const host = await createRoom(
      prisma,
      { playsetId, nickname: 'Host', mode: 'PVP_SPEED' },
      7,
    );
    sessionIds.push(host.sessionId);
    const guest = await joinRoom(prisma, { code: host.roomCode, nickname: 'Guest' }, 7);
    return { host, guest };
  }

  async function start(host: { sessionId: string; gameToken: string }) {
    return startRoom(prisma, host.sessionId, hashToken(host.gameToken));
  }

  it('freezes the current valid revision at start and ignores later edits', async () => {
    const id = await seedSet();
    const { host } = await lobby(id);

    await updateSet(id, 'Start Boundary v2', 'Current', [100, 200, 300, 400, 500]);
    const started = await start(host);
    expect(started.status).toBe('RUNNING');

    const session = await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } });
    const snapshot = session.snapshot as {
      revision: number;
      title: string;
      items: Array<{ name: string }>;
    };
    expect(snapshot.revision).toBe(2);
    expect(snapshot.title).toBe('Start Boundary v2');
    expect(snapshot.items.map((item) => item.name)).toEqual([
      'Current 100',
      'Current 200',
      'Current 300',
      'Current 400',
      'Current 500',
    ]);

    await updateSet(id, 'Start Boundary v3', 'Later', [900, 800, 700, 600, 500]);
    const after = await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } });
    expect(after.snapshot).toEqual(session.snapshot);
  });

  it('rejects start when the set is unpublished, private or archived', async () => {
    const id = await seedSet();
    const { host } = await lobby(id);

    await prisma.playset.update({ where: { id }, data: { status: 'DRAFT' } });
    await expect(start(host)).rejects.toMatchObject({ code: 'ROOM_CONTENT_UNAVAILABLE' });
    expect(
      (await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } })).status,
    ).toBe('LOBBY');

    await prisma.playset.update({
      where: { id },
      data: { status: 'PUBLISHED', visibility: 'PRIVATE' },
    });
    await expect(start(host)).rejects.toMatchObject({ code: 'ROOM_CONTENT_UNAVAILABLE' });

    await prisma.playset.update({
      where: { id },
      data: { status: 'ARCHIVED', visibility: 'UNLISTED' },
    });
    await expect(start(host)).rejects.toMatchObject({ code: 'ROOM_CONTENT_UNAVAILABLE' });
    expect(
      (await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } })).status,
    ).toBe('LOBBY');
  });

  it('does not produce a mixed snapshot under concurrent edit/start', async () => {
    const id = await seedSet();
    const { host } = await lobby(id);

    const update = updateSet(id, 'Start Boundary Concurrent', 'New', [61, 62, 63, 64, 65]);
    const [startResult] = await Promise.allSettled([start(host), update]);
    expect(startResult.status).toBe('fulfilled');
    if (startResult.status !== 'fulfilled') return;
    expect(startResult.value.status).toBe('RUNNING');

    const session = await prisma.gameSession.findUniqueOrThrow({ where: { id: host.sessionId } });
    const snapshot = session.snapshot as {
      revision: number;
      title: string;
      items: Array<{ name: string }>;
    };
    const names = snapshot.items.map((item) => item.name);
    if (snapshot.revision === 1) {
      expect(names).toEqual(['Old 10', 'Old 20', 'Old 30', 'Old 40', 'Old 50']);
    } else {
      expect(snapshot.revision).toBe(2);
      expect(names).toEqual(['New 61', 'New 62', 'New 63', 'New 64', 'New 65']);
    }
  });
});
