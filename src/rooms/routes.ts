import { Router } from 'express';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../env';
import { assertFeatureEnabled } from '../admin/flags';
import { requireGameToken } from '../middleware/game-auth';
import { actorRateLimit, sessionCreateRateLimit } from '../middleware/rate-limit';
import { ApiError } from '../middleware/error-handler';
import { recordVisitorPing } from '../telemetry/service';
import {
  createRoomSchema,
  joinRoomSchema,
  kickPlayerSchema,
  previewRoomQuerySchema,
  roomIdParamSchema,
  setLobbyRoleSchema,
  transferHostSchema,
  updateRoomSettingsSchema,
} from './schemas';
import {
  createRoom,
  endRoom,
  getRoomResults,
  getRoomState,
  joinRoom,
  kickPlayer,
  leaveMatch,
  leaveRoom,
  previewRoomByCode,
  setLobbyRole,
  startRoomWithSeed,
  transferHostInLobby,
  updateRoomSettings,
} from './service';
import type { RoomRuntime } from './runtime';
import { createRematch, leaveFinishedRoom } from './postmatch';
import { createSpectator } from './spectators';

export interface RoomsRouterDeps {
  prisma: PrismaClient;
  env: Env;
  roomRuntime?: RoomRuntime;
}

function tokenHashOf(res: { locals: Record<string, unknown> }): string {
  const value = res.locals.gameTokenHash;
  if (typeof value !== 'string') {
    // requireGameToken always sets this; defensive only.
    throw ApiError.unauthorized();
  }
  return value;
}

export function createRoomsRouter({ prisma, env, roomRuntime }: RoomsRouterDeps): Router {
  const router = Router();

  router.post('/', sessionCreateRateLimit(env), async (req, res, next) => {
    try {
      await assertFeatureEnabled(
        prisma,
        env,
        'rooms.create.enabled',
        'Room creation is temporarily paused by administrators.',
      );
      const body = createRoomSchema.parse(req.body);
      const result = await createRoom(prisma, body, env.gameTokenTtlDays);
      if ((prisma as unknown as { dailyVisitor?: unknown }).dailyVisitor) {
        void recordVisitorPing(prisma, env, {
          deviceId: body.deviceId ?? req.header('x-device-id') ?? undefined,
          ip: req.ip,
        }).catch(() => undefined);
      }
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/spectate', sessionCreateRateLimit(env), async (req, res, next) => {
    try {
      const body = joinRoomSchema.parse(req.body);
      const result = await createSpectator(prisma, body, env.gameTokenTtlDays);
      if ((prisma as unknown as { dailyVisitor?: unknown }).dailyVisitor) {
        void recordVisitorPing(prisma, env, {
          deviceId: body.deviceId ?? req.header('x-device-id') ?? undefined,
          ip: req.ip,
        }).catch(() => undefined);
      }
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/join', sessionCreateRateLimit(env), async (req, res, next) => {
    try {
      const body = joinRoomSchema.parse(req.body);
      const result = await joinRoom(prisma, body, env.gameTokenTtlDays);
      await roomRuntime?.notifyLobbyChanged(result.sessionId);
      if ((prisma as unknown as { dailyVisitor?: unknown }).dailyVisitor) {
        void recordVisitorPing(prisma, env, {
          deviceId: body.deviceId ?? req.header('x-device-id') ?? undefined,
          ip: req.ip,
        }).catch(() => undefined);
      }
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/preview', actorRateLimit(env, env.rateLimit.readMax), async (req, res, next) => {
    try {
      const { code } = previewRoomQuerySchema.parse(req.query);
      res.json(
        await previewRoomByCode(
          prisma,
          code,
          (sessionId) => roomRuntime?.previewLiveStats(sessionId) ?? null,
        ),
      );
    } catch (err) {
      next(err);
    }
  });

  router.get(
    '/:id',
    requireGameToken,
    actorRateLimit(env, env.rateLimit.readMax),
    async (req, res, next) => {
      try {
        const { id } = roomIdParamSchema.parse(req.params);
        res.json(await getRoomState(prisma, id, tokenHashOf(res)));
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/:id/results',
    requireGameToken,
    actorRateLimit(env, env.rateLimit.readMax),
    async (req, res, next) => {
      try {
        const { id } = roomIdParamSchema.parse(req.params);
        res.json(await getRoomResults(prisma, id, tokenHashOf(res)));
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/rematch',
    requireGameToken,
    actorRateLimit(env),
    async (req, res, next) => {
      try {
        const { id } = roomIdParamSchema.parse(req.params);
        const state = await createRematch(prisma, id, tokenHashOf(res), Date.now(), env.gameTokenTtlDays);
        roomRuntime?.handleRematch(id, state);
        res.json(state);
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/:id/settings',
    requireGameToken,
    actorRateLimit(env),
    async (req, res, next) => {
      try {
        const { id } = roomIdParamSchema.parse(req.params);
        const body = updateRoomSettingsSchema.parse(req.body);
        const state = await updateRoomSettings(prisma, id, tokenHashOf(res), body);
        await roomRuntime?.notifyLobbyChanged(id);
        res.json(state);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/role',
    requireGameToken,
    actorRateLimit(env),
    async (req, res, next) => {
      try {
        const { id } = roomIdParamSchema.parse(req.params);
        const body = setLobbyRoleSchema.parse(req.body);
        const result = await setLobbyRole(prisma, id, tokenHashOf(res), body.role);
        roomRuntime?.syncLobbyParticipantRole(id, result.actorId, result.role, result.state);
        await roomRuntime?.notifyLobbyChanged(id);
        res.json(result.state);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/start',
    requireGameToken,
    actorRateLimit(env),
    async (req, res, next) => {
      try {
        const { id } = roomIdParamSchema.parse(req.params);
        const tokenHash = tokenHashOf(res);
        const { state, seed } = await startRoomWithSeed(prisma, id, tokenHash);
        if (roomRuntime) {
          try {
            await roomRuntime.ensureRoom(id, seed);
          } catch {
            // Do not leave the database RUNNING without a live engine.
            try {
              await endRoom(prisma, id, tokenHash);
            } catch {
              // The original start failure is the useful error.
            }
            throw ApiError.internal('Could not start the live room.');
          }
        }
        res.json(state);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/leave',
    requireGameToken,
    actorRateLimit(env),
    async (req, res, next) => {
      try {
        const { id } = roomIdParamSchema.parse(req.params);
        const tokenHash = tokenHashOf(res);
        const current = await getRoomState(prisma, id, tokenHash);
        const result = current.status === 'FINISHED'
          ? await leaveFinishedRoom(prisma, id, tokenHash)
          : await leaveRoom(prisma, id, tokenHash);
        if (result.roomStatus === 'FINISHED') {
          if (result.hostTransferredTo) {
            await roomRuntime?.handleHostLeaveRunning(id, result.actorId, result.hostTransferredTo);
          } else {
            roomRuntime?.leavePostmatchActor(id, result.actorId);
          }
        } else if (result.roomStatus === 'LOBBY' && result.isHost) {
          await roomRuntime?.notifyLobbyLeave(id, result.actorId);
          await roomRuntime?.notifyLobbyChanged(id);
        } else if (result.isHost && result.hostTransferredTo && (result.roomStatus === 'RUNNING' || result.roomStatus === 'FINALIZING')) {
          await roomRuntime?.handleHostLeaveRunning(id, result.actorId, result.hostTransferredTo);
        } else if (result.isHost) {
          // Only cancel when no other active player remained in the room.
          roomRuntime?.closeRoom(id, 'CANCELLED');
          roomRuntime?.disconnectActor(id, result.actorId);
        } else {
          roomRuntime?.disconnectActor(id, result.actorId);
          if (result.roomStatus === 'LOBBY') await roomRuntime?.notifyLobbyChanged(id);
        }
        res.json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/leave-match',
    requireGameToken,
    actorRateLimit(env),
    async (req, res, next) => {
      try {
        const { id } = roomIdParamSchema.parse(req.params);
        const tokenHash = tokenHashOf(res);
        const result = await leaveMatch(prisma, id, tokenHash);
        await roomRuntime?.leaveMatchActor(id, result.actorId);
        res.json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/kick',
    requireGameToken,
    actorRateLimit(env),
    async (req, res, next) => {
      try {
        const { id } = roomIdParamSchema.parse(req.params);
        const body = kickPlayerSchema.parse(req.body);
        const state = await kickPlayer(prisma, id, tokenHashOf(res), body.actorId);
        roomRuntime?.disconnectActor(id, body.actorId);
        await roomRuntime?.notifyLobbyChanged(id);
        res.json(state);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/transfer-host',
    requireGameToken,
    actorRateLimit(env),
    async (req, res, next) => {
      try {
        const { id } = roomIdParamSchema.parse(req.params);
        const body = transferHostSchema.parse(req.body);
        const result = await transferHostInLobby(prisma, id, tokenHashOf(res), body.actorId);
        await roomRuntime?.notifyLobbyHostTransferred(
          id,
          result.previousHostActorId,
          result.hostActorId,
          result.hostNickname,
        );
        res.json(result.state);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/:id/end',
    requireGameToken,
    actorRateLimit(env),
    async (req, res, next) => {
      try {
        const { id } = roomIdParamSchema.parse(req.params);
        const state = await endRoom(prisma, id, tokenHashOf(res));
        if (state.status === 'CANCELLED') roomRuntime?.closeRoom(id, 'CANCELLED');
        res.json(state);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
