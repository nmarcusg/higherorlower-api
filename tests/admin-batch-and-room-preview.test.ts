import express from 'express';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import type { Env } from '../src/env';
import { errorHandler } from '../src/middleware/error-handler';
import { grantStaffMember, revokeStaffMember } from '../src/admin/system';
import { listModerationQueue, moderatePlayset } from '../src/admin/moderation';
import { listAdminCreators } from '../src/admin/creators';
import { listAdminPayments } from '../src/admin/payments';
import { listAdminPlaysets } from '../src/admin/playsets';
import { adminForceEndRoomAction, adminKickParticipantAction } from '../src/admin/live';
import { listCategories } from '../src/catalog/service';
import { isPlaysetFresh } from '../src/catalog/freshness';
import { getPublicSettings } from '../src/admin/flags';
import { formatPlaysetDisplayValue } from '../src/playsets/format';
import { createCreatorProfileRouter } from '../src/playsets/me-routes';
import {
  createCreatorPlaysetSchema,
  updateCreatorPlaysetSchema,
} from '../src/playsets/schemas';
import {
  createCreatorPlayset,
  listPublishedPlaysets,
  updateCreatorPlayset,
} from '../src/playsets/service';
import { createRoomsRouter } from '../src/rooms/routes';
import { RoomRuntime } from '../src/rooms/runtime';
import { previewRoomByCode, setLobbyRole, startRoomWithSeed } from '../src/rooms/service';
import { hashToken } from '../src/middleware/game-auth';

const env: Env = {
  nodeEnv: 'test',
  port: 0,
  databaseUrl: '',
  frontendOrigins: [],
  gameTokenTtlDays: 7,
  rateLimit: { windowMs: 60_000, max: 500, sessionMax: 500, answerMax: 500, readMax: 500 },
  logLevel: 'fatal',
  supabase: {},
  trustProxy: 0,
  providerKeys: {},
};

describe('protected superadmin guards', () => {
  it('blocks revoking or demoting a protected superadmin account with 409 PROTECTED_SUPERADMIN', async () => {
    const prismaRevoke = {
      staffMember: {
        findUnique: vi.fn().mockResolvedValue({
          userId: 'nico-id',
          role: 'SUPERADMIN',
          protected: true,
          revokedAt: null,
        }),
        count: vi.fn().mockResolvedValue(2),
      },
    } as unknown as PrismaClient;

    await expect(
      revokeStaffMember(prismaRevoke, {
        userId: 'nico-id',
        actorUserId: 'other-super',
        actorRole: 'SUPERADMIN',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PROTECTED_SUPERADMIN' });

    const txDemote = {
      staffMember: {
        findUnique: vi.fn().mockResolvedValue({
          userId: 'nico-id',
          role: 'SUPERADMIN',
          protected: true,
          revokedAt: null,
        }),
        count: vi.fn().mockResolvedValue(2),
      },
    };
    const prismaDemote = {
      $transaction: vi.fn((fn: (tx: typeof txDemote) => unknown) => Promise.resolve(fn(txDemote))),
    } as unknown as PrismaClient;

    await expect(
      grantStaffMember(prismaDemote, {
        userId: 'nico-id',
        role: 'ADMIN',
        actorUserId: 'other-super',
        actorRole: 'SUPERADMIN',
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PROTECTED_SUPERADMIN' });
  });
});

describe('system playset moderation, catalog override, and admin overviews', () => {
  it('allows ADMIN+ to hide or reinstate stale official playsets and blocks MODERATOR on system sets', async () => {
    await expect(
      moderatePlayset({} as PrismaClient, {
        playsetId: 'system-music-monthly-listeners',
        action: 'HIDE',
        reason: 'Test hide',
        actorUserId: 'mod-1',
        actorRole: 'MODERATOR',
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'ADMIN_REQUIRED' });

    const playsetUpdate = vi.fn().mockResolvedValue({
      id: 'system-music-monthly-listeners',
      title: 'Music Monthly Listeners',
      status: 'PUBLISHED',
      visibility: 'PUBLIC',
      moderationState: 'APPROVED',
      moderationReason: 'Reinstated from monthly snapshot',
      moderatedAt: new Date('2026-11-25T00:00:00Z'),
    });
    const categoryUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      playset: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'system-music-monthly-listeners',
          moderationState: 'HIDDEN',
          status: 'PUBLISHED',
        }),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
        fn({
          playset: { update: playsetUpdate },
          category: { updateMany: categoryUpdateMany },
          playsetReport: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
          adminAuditLog: { create: vi.fn().mockResolvedValue({}) },
        }),
      ),
    } as unknown as PrismaClient;

    const updated = await moderatePlayset(prisma, {
      playsetId: 'system-music-monthly-listeners',
      action: 'RESTORE',
      reason: 'Reinstated from monthly snapshot',
      allowStaleOverride: true,
      actorUserId: 'admin-1',
      actorRole: 'ADMIN',
    });

    expect(updated.moderationState).toBe('APPROVED');
    expect(categoryUpdateMany).toHaveBeenCalledWith({
      where: { playsetId: 'system-music-monthly-listeners' },
      data: { allowStaleOverride: true },
    });
  });

  it('reflects HIDDEN moderationState and allowStaleOverride in catalog availability and freshness', async () => {
    const staleDate = new Date(Date.now() - 90 * 86_400_000);
    const items = [
      { id: '1', name: 'Artist A', value: 100, displayValue: '100', imageUrl: null, attribution: null, sourceLabel: 'Metrika', sourceYear: 2026, sortOrder: 1 },
      { id: '2', name: 'Artist B', value: 200, displayValue: '200', imageUrl: null, attribution: null, sourceLabel: 'Metrika', sourceYear: 2026, sortOrder: 2 },
    ];

    const makePrisma = (moderationState: string, allowStaleOverride: boolean) =>
      ({
        category: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: 'music-monthly-listeners',
              lastRefreshedAt: staleDate,
              lastRefreshStatus: 'SUCCEEDED',
              allowStaleOverride,
            },
          ]),
          findUnique: vi.fn().mockResolvedValue({
            lastRefreshedAt: staleDate,
            allowStaleOverride,
          }),
        },
        playset: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: 'system-music-monthly-listeners',
              status: 'PUBLISHED',
              visibility: 'PUBLIC',
              moderationState,
              moderationReason: moderationState === 'HIDDEN' ? 'Maintenance pause' : null,
              items,
            },
          ]),
        },
      }) as unknown as PrismaClient;

    // Reinstated stale category becomes DEGRADED & playable
    const reinstatedPrisma = makePrisma('APPROVED', true);
    const reinstatedCatalog = await listCategories(reinstatedPrisma, env);
    const monthly = reinstatedCatalog.categories.find((c) => c.id === 'music-monthly-listeners')!;
    expect(monthly.availability).toBe('DEGRADED');
    expect(monthly.playable).toBe(true);
    expect(monthly.allowStaleOverride).toBe(true);
    await expect(
      isPlaysetFresh(reinstatedPrisma as never, 'system-music-monthly-listeners', Date.now()),
    ).resolves.toBe(true);

    // Hidden system playset becomes UNAVAILABLE even when allowStaleOverride is true
    const hiddenPrisma = makePrisma('HIDDEN', true);
    const hiddenCatalog = await listCategories(hiddenPrisma, env);
    const hiddenMonthly = hiddenCatalog.categories.find((c) => c.id === 'music-monthly-listeners')!;
    expect(hiddenMonthly.availability).toBe('UNAVAILABLE');
    expect(hiddenMonthly.playable).toBe(false);
    expect(hiddenMonthly.unavailableReason).toContain('Maintenance pause');
  });

  it('returns moderation overview, creator staffRole, playsets sorting, and payment summary', async () => {
    const modPrisma = {
      playset: {
        count: vi.fn().mockResolvedValue(4),
        findMany: vi.fn().mockResolvedValue([]),
      },
      playsetReport: {
        count: vi.fn().mockResolvedValue(2),
        groupBy: vi.fn().mockResolvedValue([{ playsetId: 'p1', _count: { id: 2 } }]),
      },
      $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
    } as unknown as PrismaClient;
    const modQueue = await listModerationQueue(modPrisma, { tab: 'recent', limit: 10, offset: 0 });
    expect(modQueue.overview.openReportsTotalCount).toBe(2);
    expect(modQueue.overview.openReportsPlaysetsCount).toBe(1);

    const creatorPrisma = {
      $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
      creatorProfile: {
        findMany: vi.fn().mockResolvedValue([
          {
            userId: 'u-super',
            handle: 'nico',
            displayName: 'Nicolas',
            email: 'n@example.com',
            authProvider: 'google',
            tier: 'PRO',
            maxPlaysets: 25,
            maxItemsPerSet: 200,
            proUnlockedAt: null,
            createdAt: new Date(),
            lastSeenAt: new Date(),
          },
        ]),
        count: vi.fn().mockResolvedValue(1),
      },
      playset: { findMany: vi.fn().mockResolvedValue([]) },
      uploadedMedia: { groupBy: vi.fn().mockResolvedValue([]) },
      creatorRestriction: { findMany: vi.fn().mockResolvedValue([]) },
      staffMember: { findMany: vi.fn().mockResolvedValue([{ userId: 'u-super', role: 'SUPERADMIN' }]) },
    } as unknown as PrismaClient;
    const creatorsRes = await listAdminCreators(creatorPrisma, { limit: 10, offset: 0 });
    expect(creatorsRes.creators[0].staffRole).toBe('SUPERADMIN');

    const playsetFindMany = vi.fn().mockResolvedValue([
      {
        id: 'p-b',
        title: 'Beta',
        description: '',
        metricName: 'M',
        metricUnit: 'u',
        visibility: 'PUBLIC',
        status: 'PUBLISHED',
        moderationState: 'APPROVED',
        moderationReason: null,
        autoFlags: [],
        revision: 1,
        publishedAt: null,
        updatedAt: new Date(),
        creatorId: null,
        _count: { items: 5, reports: 1, sessions: 5 },
      },
      {
        id: 'p-a',
        title: 'Alpha',
        description: '',
        metricName: 'M',
        metricUnit: 'u',
        visibility: 'PUBLIC',
        status: 'PUBLISHED',
        moderationState: 'APPROVED',
        moderationReason: null,
        autoFlags: [],
        revision: 1,
        publishedAt: null,
        updatedAt: new Date(),
        creatorId: null,
        _count: { items: 5, reports: 4, sessions: 20 },
      },
    ]);
    const playsetPrisma = {
      $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
      playset: { findMany: playsetFindMany, count: vi.fn().mockResolvedValue(2) },
    } as unknown as PrismaClient;
    const sortedByPlays = await listAdminPlaysets(playsetPrisma, {
      kind: 'all',
      sortBy: 'plays',
      sortDir: 'desc',
      limit: 10,
      offset: 0,
    });
    expect(sortedByPlays.playsets.map((p) => p.id)).toEqual(['p-a', 'p-b']);

    const payPrisma = {
      $transaction: vi.fn(async (ops: Array<Promise<unknown>>) => Promise.all(ops)),
      payment: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            { provider: 'XENDIT', status: 'COMPLETED', amountMinor: 19900, currency: 'PHP' },
            { provider: 'KOFI', status: 'UNMATCHED', amountMinor: 400, currency: 'USD' },
            { provider: 'ADMIN_GRANT', status: 'COMPLETED', amountMinor: 0, currency: 'PHP' },
          ]),
        count: vi.fn().mockResolvedValue(3),
      },
    } as unknown as PrismaClient;
    const payRes = await listAdminPayments(payPrisma, { limit: 10, offset: 0 });
    expect(payRes.summary).toMatchObject({
      totalCount: 3,
      completedCount: 2,
      unmatchedCount: 1,
      adminGrantCount: 1,
      revenueByCurrency: [{ currency: 'PHP', amountMinor: 19900, count: 1 }],
    });
  });
});

describe('admin force-end / kick reflection, room preview (QA-27), and lobby role toggle', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          }),
      ),
    );
  });

  it('persists and broadcasts admin endedBy/endReason and admin kick attribution', async () => {
    let savedSettings: Record<string, unknown> = { mode: 'PVP_SPEED' };
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'sess-1' }]),
      gameSession: {
        findUnique: vi.fn().mockImplementation(async () => ({
          id: 'sess-1',
          kind: 'ROOM',
          status: 'LOBBY',
          roomCode: 'XYZ123',
          hostActorId: 'actor-1',
          settings: savedSettings,
        })),
        updateMany: vi.fn().mockImplementation(async ({ data }: { data: { settings?: Record<string, unknown> } }) => {
          if (data.settings) savedSettings = data.settings;
          return { count: 1 };
        }),
      },
      gameResult: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        findMany: vi.fn().mockResolvedValue([]),
      },
      adminAuditLog: { create: vi.fn().mockResolvedValue({}) },
    } as unknown as PrismaClient;

    const runtime = new RoomRuntime({
      prisma,
      finalizer: { finalize: async () => undefined },
    });
    const emittedEnded: unknown[] = [];
    const emittedError: unknown[] = [];
    const hostSocket = {
      id: 'sock-host',
      emit: (ev: string, payload: unknown) => {
        if (ev === 'room:ended') emittedEnded.push(payload);
        if (ev === 'room:error') emittedError.push(payload);
      },
      disconnect: vi.fn(),
    };
    const guestSocket = {
      id: 'sock-guest',
      emit: (ev: string, payload: unknown) => {
        if (ev === 'room:error') emittedError.push(payload);
      },
      disconnect: vi.fn(),
    };
    const internals = runtime as unknown as { lobbySockets: Map<string, Map<string, unknown>> };
    internals.lobbySockets.set(
      'sess-1',
      new Map([
        ['actor-1', hostSocket],
        ['actor-2', guestSocket],
      ]),
    );

    await adminKickParticipantAction(prisma, runtime, {
      sessionId: 'sess-1',
      actorId: 'actor-2',
      reason: 'Abusive chat nickname',
      actorUserId: 'admin-1',
      actorRole: 'ADMIN',
    });
    expect(emittedError).toEqual([
      expect.objectContaining({
        code: 'REMOVED_FROM_ROOM',
        kickedBy: 'ADMIN',
        reason: 'Abusive chat nickname',
        message: 'You were removed from the room by an administrator. Reason: Abusive chat nickname',
      }),
    ]);

    await adminForceEndRoomAction(prisma, runtime, {
      sessionId: 'sess-1',
      reason: 'Violates community guidelines',
      actorUserId: 'admin-1',
      actorRole: 'ADMIN',
    });
    expect(savedSettings.endedBy).toBe('ADMIN');
    expect(savedSettings.endReason).toBe('Violates community guidelines');
    expect(emittedEnded).toEqual([
      expect.objectContaining({
        sessionId: 'sess-1',
        status: 'CANCELLED',
        endedBy: 'ADMIN',
        endReason: 'Violates community guidelines',
      }),
    ]);
    runtime.stop();
  });

  it('serves QA-27 GET /rooms/preview stats and supports toggling PLAYER/SPECTATOR with >=2 players guard', async () => {
    const future = new Date(Date.now() + 86_400_000);
    const hostToken = 'a'.repeat(64);
    const guestToken = 'b'.repeat(64);
    const session = {
      id: 'room-preview-1',
      roomCode: 'ABC234',
      kind: 'ROOM',
      status: 'LOBBY',
      mode: 'PVP_SPEED',
      rulesVersion: 'v1',
      playsetId: 'system-movies',
      hostActorId: 'actor-host',
      hostTokenHash: hashToken(hostToken),
      credentialExpiresAt: future,
      settings: { mode: 'PVP_SPEED', roundCount: 5, roundDurationMs: 15_000, minPlayers: 2, maxPlayers: 12 },
      snapshot: { playsetId: 'system-movies', title: 'Movie Rating', metricName: 'TMDB vote average' },
      playset: { title: 'Movie Rating', metricName: 'TMDB vote average' },
      createdAt: new Date('2026-11-25T00:00:00Z'),
      startedAt: null,
      finishedAt: null,
      results: [
        {
          id: 'res-host',
          sessionId: 'room-preview-1',
          actorId: 'actor-host',
          nickname: 'HostOne',
          tokenHash: hashToken(hostToken),
          credentialExpiresAt: future,
          status: 'ACTIVE',
          role: 'PLAYER' as 'PLAYER' | 'SPECTATOR',
          score: 0,
          maxStreak: 0,
          finalHp: null,
          eliminated: false,
          disconnectCount: 0,
          eliminationReason: null,
          createdAt: new Date(1000),
        },
        {
          id: 'res-guest',
          sessionId: 'room-preview-1',
          actorId: 'actor-guest',
          nickname: 'GuestTwo',
          tokenHash: hashToken(guestToken),
          credentialExpiresAt: future,
          status: 'ACTIVE',
          role: 'PLAYER' as 'PLAYER' | 'SPECTATOR',
          score: 0,
          maxStreak: 0,
          finalHp: null,
          eliminated: false,
          disconnectCount: 0,
          eliminationReason: null,
          createdAt: new Date(2000),
        },
      ],
    };

    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
      $queryRaw: vi.fn().mockResolvedValue([{ id: session.id }]),
      gameSession: {
        findFirst: vi.fn().mockImplementation(async ({ where }: { where: { roomCode?: string } }) =>
          where.roomCode === 'ABC234' ? session : null,
        ),
        findUnique: vi.fn().mockResolvedValue(session),
      },
      gameResult: {
        findFirst: vi.fn().mockImplementation(async ({ where }: { where: { tokenHash?: string } }) => {
          const found = session.results.find((r) => r.tokenHash === where.tokenHash);
          return found ? { ...found, session } : null;
        }),
        findMany: vi.fn().mockResolvedValue([]),
        update: vi.fn().mockImplementation(async ({ where, data }: { where: { id: string }; data: { role?: 'PLAYER' | 'SPECTATOR' } }) => {
          const row = session.results.find((r) => r.id === where.id)!;
          if (data.role) row.role = data.role;
          return row;
        }),
      },
    } as unknown as PrismaClient;

    const preview = await previewRoomByCode(prisma, 'abc234');
    expect(preview).toMatchObject({
      roomCode: 'ABC234',
      status: 'LOBBY',
      playsetTitle: 'Movie Rating',
      metricName: 'TMDB vote average',
      hostNickname: 'HostOne',
      playerCount: 2,
      spectatorCount: 0,
      joinableAsPlayer: true,
    });

    // HTTP route smoke check for GET /preview and POST /:id/role
    const app = express();
    app.use(express.json());
    app.use('/api/v1/rooms', createRoomsRouter({ prisma, env }));
    app.use(errorHandler);
    const server = createServer(app);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/rooms`;

    const httpPreview = await fetch(`${base}/preview?code=ABC234`);
    expect(httpPreview.status).toBe(200);
    expect((await httpPreview.json()) as { playerCount: number }).toMatchObject({ playerCount: 2 });

    // Guest toggles to SPECTATOR in lobby -> only 1 playing participant left
    const toggled = await setLobbyRole(prisma, session.id, hashToken(guestToken), 'SPECTATOR');
    expect(toggled.role).toBe('SPECTATOR');
    expect(toggled.state.capacity.current).toBe(1);

    // Start rejects when fewer than 2 are set to Playing
    await expect(
      startRoomWithSeed(prisma, session.id, hashToken(hostToken)),
    ).rejects.toMatchObject({ code: 'ROOM_NOT_ENOUGH_PLAYERS' });

    // Guest toggles back to PLAYER -> 2 playing again
    const toggledBack = await fetch(`${base}/${session.id}/role`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${guestToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ role: 'PLAYER' }),
    });
    expect(toggledBack.status).toBe(200);
    const backJson = (await toggledBack.json()) as { capacity: { current: number }; you: { role: string } };
    expect(backJson.capacity.current).toBe(2);
    expect(backJson.you.role).toBe('PLAYER');
  });
});

describe('QA-31 pre-approval community listing, creator notifications & media settings flag', () => {
  it('requires APPROVED moderationState for custom sets while keeping non-hidden system sets listed', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const count = vi.fn().mockResolvedValue(0);
    const prisma = {
      $transaction: vi.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
      playset: { findMany, count },
    } as unknown as PrismaClient;

    await listPublishedPlaysets(prisma, { limit: 24, offset: 0, kind: 'custom' });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: 'PUBLISHED',
          visibility: 'PUBLIC',
          AND: [
            {
              NOT: { id: { startsWith: 'system-' } },
              moderationState: 'APPROVED',
            },
          ],
        },
      }),
    );
  });

  it('creates creatorNotification records when moderators APPROVE, HIDE, or REMOVE a custom playset', async () => {
    const createNotif = vi.fn().mockResolvedValue({});
    const makePrisma = (visibility: 'PUBLIC' | 'UNLISTED', nextState: 'APPROVED' | 'HIDDEN' | 'REMOVED') =>
      ({
        playset: {
          findUnique: vi.fn().mockResolvedValue({
            id: 'custom-set-1',
            creatorId: 'creator-1',
            visibility,
            moderationState: 'UNREVIEWED',
            status: 'PUBLISHED',
          }),
        },
        $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
          fn({
            playset: {
              update: vi.fn().mockResolvedValue({
                id: 'custom-set-1',
                title: 'My Custom Set',
                status: 'PUBLISHED',
                visibility,
                moderationState: nextState,
                moderationReason: 'Reviewed by mod',
                moderatedAt: new Date('2026-11-25T02:50:00Z'),
              }),
            },
            playsetReport: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
            adminAuditLog: { create: vi.fn().mockResolvedValue({}) },
            creatorNotification: { create: createNotif },
          }),
        ),
      }) as unknown as PrismaClient;

    await moderatePlayset(makePrisma('PUBLIC', 'APPROVED'), {
      playsetId: 'custom-set-1',
      action: 'APPROVE',
      reason: 'Looks great',
      actorUserId: 'mod-1',
      actorRole: 'MODERATOR',
    });
    expect(createNotif).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        userId: 'creator-1',
        type: 'PLAYSET_APPROVED',
        playsetId: 'custom-set-1',
        title: 'Playset approved',
      }),
    });

    await moderatePlayset(makePrisma('PUBLIC', 'HIDDEN'), {
      playsetId: 'custom-set-1',
      action: 'HIDE',
      reason: 'Unverified stats',
      actorUserId: 'mod-1',
      actorRole: 'MODERATOR',
    });
    expect(createNotif).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        type: 'PLAYSET_HIDDEN',
        message: '"My Custom Set" was hidden from Community: Unverified stats',
      }),
    });

    await moderatePlayset(makePrisma('PUBLIC', 'REMOVED'), {
      playsetId: 'custom-set-1',
      action: 'REMOVE',
      reason: 'Policy violation',
      actorUserId: 'mod-1',
      actorRole: 'MODERATOR',
    });
    expect(createNotif).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        type: 'PLAYSET_REMOVED',
        message: '"My Custom Set" was removed by moderation: Policy violation',
      }),
    });
  });

  it('serves GET /api/v1/me/notifications and POST /api/v1/me/notifications/read and exposes mediaStorageConfigured', async () => {
    const publicDisabled = await getPublicSettings(
      { appSetting: { findMany: vi.fn().mockResolvedValue([]) } } as unknown as PrismaClient,
      env,
    );
    expect(publicDisabled.features.mediaStorageConfigured).toBe(false);

    const publicEnabled = await getPublicSettings(
      { appSetting: { findMany: vi.fn().mockResolvedValue([]) } } as unknown as PrismaClient,
      { ...env, supabase: { url: 'https://example.supabase.co', secretKey: 'sb_secret_test' } },
    );
    expect(publicEnabled.features.mediaStorageConfigured).toBe(true);

    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    let unread = 1;
    const prisma = {
      creatorNotification: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: '11111111-1111-4111-8111-111111111111',
            userId: 'creator-1',
            type: 'PLAYSET_APPROVED',
            playsetId: 'custom-1',
            title: 'Playset approved',
            message: '"My Custom Set" was approved and is now live in Community.',
            readAt: null,
            createdAt: new Date('2026-11-25T02:50:00Z'),
          },
        ]),
        count: vi.fn().mockImplementation(async () => unread),
        updateMany: vi.fn().mockImplementation(async (args) => {
          unread = 0;
          return updateMany(args);
        }),
      },
    } as unknown as PrismaClient;

    const app = express();
    app.use(express.json());
    app.use(
      '/api/v1/me',
      createCreatorProfileRouter({
        prisma,
        env,
        verifyCreator: async () => ({
          id: 'creator-1',
          email: 'creator@example.com',
          authProvider: 'google',
        }),
      }),
    );
    app.use(errorHandler);
    const server = createServer(app);
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/me`;

      const listRes = await fetch(`${base}/notifications`, {
        headers: { authorization: 'Bearer aaaa.bbbb.cccc' },
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        unreadCount: number;
        notifications: Array<{ id: string; title: string }>;
      };
      expect(listJson.unreadCount).toBe(1);
      expect(listJson.notifications[0]?.title).toBe('Playset approved');

      const readRes = await fetch(`${base}/notifications/read`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer aaaa.bbbb.cccc',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ids: ['11111111-1111-4111-8111-111111111111'] }),
      });
      expect(readRes.status).toBe(200);
      expect((await readRes.json()) as { unreadCount: number }).toEqual({ unreadCount: 0 });
      expect(updateMany).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('QA-32 custom metric units & configurable decimal precision', () => {
  it('formats values across Auto and explicit 0-6 decimal places with suffix, currency prefix, and attached units', () => {
    expect(formatPlaysetDisplayValue(88, 'mm', null)).toBe('88 mm');
    expect(formatPlaysetDisplayValue(88, 'mm', 0)).toBe('88 mm');
    expect(formatPlaysetDisplayValue(88.5, 'mm', 2)).toBe('88.50 mm');
    expect(formatPlaysetDisplayValue(1234.5, 'km/h', 1)).toBe('1,234.5 km/h');
    expect(formatPlaysetDisplayValue(1.23456789, 'u', null)).toBe('1.234568 u');
    expect(formatPlaysetDisplayValue(1234.56, '$', 2)).toBe('$1,234.56');
    expect(formatPlaysetDisplayValue(-42.5, '₱', 2)).toBe('-₱42.50');
    expect(formatPlaysetDisplayValue(98.4, '%', 1)).toBe('98.4%');
    expect(formatPlaysetDisplayValue(8.75, '/10', 2)).toBe('8.75/10');
    expect(formatPlaysetDisplayValue(22.5, '°C', null)).toBe('22.5°C');
    expect(formatPlaysetDisplayValue(1e18, 'USD', 0)).toBe('1,000,000,000,000,000,000 USD');
  });

  it('validates decimalPlaces bounds (null or integer 0..6) in creator schemas', () => {
    const base = {
      title: 'Tank Calibers',
      description: 'WWII gun calibers',
      metricName: 'Caliber',
      metricUnit: 'mm',
      items: [],
    };
    expect(createCreatorPlaysetSchema.safeParse({ ...base, decimalPlaces: null }).success).toBe(true);
    expect(createCreatorPlaysetSchema.safeParse({ ...base, decimalPlaces: 0 }).success).toBe(true);
    expect(createCreatorPlaysetSchema.safeParse({ ...base, decimalPlaces: 6 }).success).toBe(true);
    expect(createCreatorPlaysetSchema.safeParse({ ...base, decimalPlaces: -1 }).success).toBe(false);
    expect(createCreatorPlaysetSchema.safeParse({ ...base, decimalPlaces: 7 }).success).toBe(false);
    expect(createCreatorPlaysetSchema.safeParse({ ...base, decimalPlaces: 1.5 }).success).toBe(false);
    expect(
      updateCreatorPlaysetSchema.safeParse({ ...base, expectedRevision: 1, decimalPlaces: 2 }).success,
    ).toBe(true);
  });

  it('persists decimalPlaces and formats item displayValue using metricUnit and decimalPlaces on create and update', async () => {
    const createdRows: Array<Record<string, unknown>> = [];
    let currentDecimalPlaces: number | null = 1;
    let currentMetricUnit = 'mm';
    const prisma = {
      creatorProfile: { findUnique: vi.fn().mockResolvedValue(null) },
      creatorDevice: { findMany: vi.fn().mockResolvedValue([]) },
      playset: {
        count: vi.fn().mockResolvedValue(0),
        create: vi.fn().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
          createdRows.push(data);
          return data;
        }),
        findFirst: vi.fn().mockImplementation(async () => ({
          id: 'custom-unit-1',
          creatorId: 'creator-1',
          title: 'Tank Calibers',
          description: 'WWII guns',
          metricName: 'Caliber',
          metricUnit: currentMetricUnit,
          decimalPlaces: currentDecimalPlaces,
          visibility: 'PRIVATE',
          status: 'DRAFT',
          revision: 1,
          moderationState: 'UNREVIEWED',
          moderationReason: null,
          publishedAt: null,
          updatedAt: new Date('2026-11-25T03:00:00Z'),
          items: [
            {
              id: 'item-1',
              name: 'Tiger I',
              value: '88',
              displayValue: formatPlaysetDisplayValue(88, currentMetricUnit, currentDecimalPlaces),
              imageUrl: null,
              mediaId: null,
              attribution: null,
              sourceLabel: 'Spec',
              sourceYear: null,
              sortOrder: 0,
            },
          ],
        })),
      },
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
        fn({
          playset: {
            updateMany: vi.fn().mockImplementation(async ({ data }: { data: { metricUnit: string; decimalPlaces: number | null } }) => {
              currentMetricUnit = data.metricUnit;
              currentDecimalPlaces = data.decimalPlaces;
              return { count: 1 };
            }),
          },
          playsetItem: {
            deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
            createMany: vi.fn().mockImplementation(async ({ data }: { data: Array<Record<string, unknown>> }) => {
              createdRows.push(...data);
              return { count: data.length };
            }),
          },
        }),
      ),
    } as unknown as PrismaClient;

    await createCreatorPlayset(prisma, 'creator-1', {
      title: 'Tank Calibers',
      description: 'WWII guns',
      metricName: 'Caliber',
      metricUnit: 'mm',
      decimalPlaces: 1,
      items: [{ name: 'Tiger I', value: 88, sourceLabel: 'Spec' }],
    });

    expect(createdRows[0]).toMatchObject({
      metricUnit: 'mm',
      decimalPlaces: 1,
      items: {
        create: [expect.objectContaining({ displayValue: '88.0 mm' })],
      },
    });

    const updated = await updateCreatorPlayset(prisma, 'creator-1', 'custom-unit-1', {
      title: 'Tank Calibers',
      description: 'WWII guns',
      metricName: 'Caliber',
      metricUnit: 'cm',
      decimalPlaces: 2,
      expectedRevision: 1,
      items: [{ id: 'item-1', name: 'Tiger I', value: 8.8, sourceLabel: 'Spec' }],
    });
    expect(updated.metricUnit).toBe('cm');
    expect(updated.decimalPlaces).toBe(2);
    expect(createdRows[1]).toMatchObject({ displayValue: '8.80 cm' });
  });
});
