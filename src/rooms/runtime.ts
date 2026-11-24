import type { Prisma, PrismaClient } from '@prisma/client';
import { getRoomState, readRoomSettings, recordDisconnect, markDisconnectForfeit, type RoomEndedBy, type RoomStateView, type StartedRoomSeed } from './service';

function isForfeitedReason(reason: string | null | undefined): boolean {
  return reason === 'DISCONNECT_FORFEIT' || reason === 'MATCH_LEFT';
}
import { cancelSoleDisconnectedLobby, transferFinishedHost, transferLobbyHost } from './postmatch';
import { LOBBY_TTL_MS } from './presets';
import {
  EngineError,
  SpeedEngine,
  type EngineChoice,
  type EngineEvent,
  type EngineItem,
  type EnginePublicState,
  type WatchState,
  type AnswerAck,
} from './engine';
import { ScoreRaceEngine, type ScoreRaceAck, type ScoreRaceState } from './score-race-engine';

export interface RoomSocket {
  id: string;
  emit: (event: string, payload: unknown) => unknown;
  disconnect: (close?: boolean) => unknown;
}

export interface RoomStanding {
  actorId: string;
  nickname: string;
  score: number;
  eliminated: boolean;
  maxStreak?: number;
  finalHp?: number | null;
  eliminationReason?: string | null;
}

export interface RoomFinalizePayload {
  sessionId: string;
  standings: RoomStanding[];
  finishedAt: Date;
  credentialExpiresAt: Date;
}

export interface RoomFinalizer {
  finalize(payload: RoomFinalizePayload): Promise<void>;
}

export interface RoomRuntimeDeps {
  prisma: PrismaClient;
  finalizer: RoomFinalizer;
  credentialTtlMs?: number;
  sweepIntervalMs?: number;
  /** In-memory receipt/terminal-room retention window. Default 30s. */
  retryWindowMs?: number;
  now?: () => number;
  random?: () => number;
  questionIds?: () => string;
  onFinalizeError?: (err: unknown) => void;
}

export interface ActiveRoom {
  sessionId: string;
  roomCode: string;
  hostActorId: string;
  engine: SpeedEngine | ScoreRaceEngine;
  sockets: Map<string, RoomSocket>;
  spectators: Map<string, RoomSocket>;
  disconnectCounts: Map<string, number>;
  queue: Promise<void>;
  finalizing: boolean;
  finalized: boolean;
  terminalStatus: 'CANCELLED' | 'FINISHED' | null;
  terminalAt: number | null;
  endedBy?: RoomEndedBy;
  endReason?: string | null;
  hostAbsentSince: number | null;
  postmatchChecking: boolean;
  postmatchDirty: boolean;
  hostTransferAttempted: boolean;
  postmatchRetryAt?: number;
}

interface RecoveredPostmatch {
  sessionId: string;
  terminalStatus: 'FINISHED';
  terminalAt: number;
  sockets: Map<string, RoomSocket>;
  spectators: Map<string, RoomSocket>;
  queue: Promise<void>;
  hostAbsentSince: number | null;
  postmatchChecking: boolean;
  postmatchDirty: boolean;
  hostTransferAttempted: boolean;
  postmatchRetryAt?: number;
}
type PostmatchPresence = ActiveRoom | RecoveredPostmatch;

/** Safe terminal projection for a cancelled retained room. */
export interface CancelledRoomState {
  sessionId: string;
  mode: string;
  rulesVersion: string;
  status: 'CANCELLED';
  phase: 'CANCELLED';
  stateVersion: number;
  serverNow: number;
  question: null;
  standings: null;
  roundResult: null;
  endedBy?: RoomEndedBy | null;
  endReason?: string | null;
  you: { actorId: string; nickname: string };
}

type RoomWatchState = WatchState & { readOnly?: true; you?: { actorId: string; nickname: string } | null; players?: unknown[] };

const DEFAULT_TTL_MS = 7 * 86_400_000;
const POSTMATCH_RETENTION_MS = 30 * 60_000;
const HOST_GRACE_MS = 30_000;

function snapshotItems(snapshot: Prisma.JsonValue): EngineItem[] {
  const raw = (snapshot ?? {}) as { items?: unknown };
  if (!Array.isArray(raw.items)) {
    throw new EngineError(500, 'INVALID_SNAPSHOT', 'Room snapshot has no items.');
  }
  return raw.items.map((entry) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new EngineError(500, 'INVALID_SNAPSHOT', 'Room snapshot contains an invalid item.');
    }
    const item = entry as Record<string, unknown>;
    if (
      typeof item.id !== 'string' ||
      typeof item.name !== 'string' ||
      typeof item.value !== 'number' ||
      typeof item.displayValue !== 'string'
    ) {
      throw new EngineError(500, 'INVALID_SNAPSHOT', 'Room snapshot contains an invalid item.');
    }
    return {
      id: item.id,
      name: item.name,
      value: item.value,
      displayValue: item.displayValue,
      imageUrl: typeof item.imageUrl === 'string' ? item.imageUrl : null,
      attribution: typeof item.attribution === 'string' ? item.attribution : null,
      sourceLabel: typeof item.sourceLabel === 'string' ? item.sourceLabel : undefined,
      sourceYear: typeof item.sourceYear === 'number' ? item.sourceYear : null,
    };
  });
}

/**
 * In-process live room runtime.
 *
 * Membership/lifecycle remain authoritative in PostgreSQL. This runtime only
 * owns live rounds, sockets and the in-memory scoreboard. Every room command and
 * timer tick is serialized through one Promise queue.
 */
export class RoomRuntime {
  private readonly prisma: PrismaClient;
  private readonly finalizer: RoomFinalizer;
  private readonly credentialTtlMs: number;
  private readonly sweepIntervalMs: number;
  private readonly retryWindowMs: number;
  private readonly now: () => number;
  private readonly random?: () => number;
  private readonly questionIds?: () => string;
  private readonly onFinalizeError?: (err: unknown) => void;
  private readonly rooms = new Map<string, ActiveRoom>();
  private readonly recoveredPostmatches = new Map<string, RecoveredPostmatch>();
  /** One shared initialization per session; no duplicate engines per room. */
  private readonly initializations = new Map<string, Promise<ActiveRoom | null>>();
  /** Sessions closed while their room is still loading must not be resurrected. */
  private readonly closingDuringInit = new Set<string>();
  /** Revoked runtime authority, keyed sessionId:actorId, bounded by retryWindowMs. */
  private readonly revokedActors = new Map<string, number>();
  private readonly lobbySockets = new Map<string, Map<string, RoomSocket>>();
  /** Host identity for currently tracked lobby sockets; absence is never inferred from a new guest attach. */
  private readonly lobbyHostActorIds = new Map<string, string>();
  /** Confirmed socket-loss markers, retained so a later guest attach can complete a host handoff. */
  private readonly lobbyHostLosses = new Map<string, { actorId: string; at: number }>();
  private readonly lobbySpectators = new Map<string, Map<string, RoomSocket>>();
  private readonly lobbySpectatorViews = new Map<string, Map<string, RoomStateView>>();
  private readonly socketOwner = new WeakMap<RoomSocket, { sessionId: string; actorId: string; role?: 'PLAYER' | 'SPECTATOR' }>();
  private readonly standingsTimers = new Map<ActiveRoom, NodeJS.Timeout>();
  private readonly watchTimers = new Map<ActiveRoom, NodeJS.Timeout>();
  /** Last public spectator projection sent per live room (serverNow is excluded). */
  private readonly watchStateSignatures = new WeakMap<ActiveRoom, string>();
  private timer: NodeJS.Timeout | null = null;
  private stopping = false;

  constructor(deps: RoomRuntimeDeps) {
    this.prisma = deps.prisma;
    this.finalizer = deps.finalizer;
    this.credentialTtlMs = deps.credentialTtlMs ?? DEFAULT_TTL_MS;
    this.sweepIntervalMs = deps.sweepIntervalMs ?? 100;
    this.retryWindowMs = deps.retryWindowMs ?? 30_000;
    this.now = deps.now ?? Date.now;
    this.random = deps.random;
    this.questionIds = deps.questionIds;
    this.onFinalizeError = deps.onFinalizeError;
  }

  start(): void {
    if (this.timer) return;
    this.stopping = false;
    this.timer = setInterval(() => {
      void this.sweepOnce();
    }, this.sweepIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const room of this.standingsTimers.keys()) this.flushStandings(room);
    for (const timer of this.watchTimers.values()) clearTimeout(timer);
    this.watchTimers.clear();
  }

  hasRoom(sessionId: string): boolean {
    return this.rooms.has(sessionId);
  }

  /** Safe live stats snapshot for QA-27 pre-join room preview. */
  previewLiveStats(sessionId: string): {
    phase: string;
    currentRound: number;
    totalRounds: number;
    topScore: number | null;
    leaders: Array<{ nickname: string; score: number; eliminated: boolean }>;
  } | null {
    const room = this.rooms.get(sessionId);
    if (!room) return null;
    const now = this.now();
    const watch = room.engine.watchState(now);
    const standings = [...watch.standings].sort((a, b) => b.score - a.score);
    return {
      phase: room.terminalStatus ?? room.engine.phase,
      currentRound: watch.roundNumber ?? 0,
      totalRounds: watch.totalRounds ?? 0,
      topScore: standings.length > 0 ? standings[0].score : null,
      leaders: standings.slice(0, 3).map((entry) => ({
        nickname: entry.nickname,
        score: entry.score,
        eliminated: entry.eliminated,
      })),
    };
  }

  /** Read-only live snapshot of connected sockets and active rooms for Admin Console. */
  adminSnapshot(): {
    activeRooms: number;
    lobbyRooms: number;
    postmatchRooms: number;
    connectedSockets: number;
    rooms: Array<{
      sessionId: string;
      roomCode: string;
      mode: string;
      phase: string;
      status: string;
      playerCount: number;
      connectedPlayers: number;
      connectedSpectators: number;
      hostActorId: string;
    }>;
  } {
    const lobbyIds = new Set<string>();
    let connectedSockets = 0;

    for (const [sid, map] of this.lobbySockets) {
      if (map.size > 0) lobbyIds.add(sid);
      connectedSockets += map.size;
    }
    for (const [sid, map] of this.lobbySpectators) {
      if (map.size > 0) lobbyIds.add(sid);
      connectedSockets += map.size;
    }

    let activeRooms = 0;
    let retainedTerminal = 0;
    const rooms: Array<{
      sessionId: string;
      roomCode: string;
      mode: string;
      phase: string;
      status: string;
      playerCount: number;
      connectedPlayers: number;
      connectedSpectators: number;
      hostActorId: string;
    }> = [];

    for (const room of this.rooms.values()) {
      connectedSockets += room.sockets.size + room.spectators.size;
      if (room.terminalStatus === null) activeRooms += 1;
      else retainedTerminal += 1;
      rooms.push({
        sessionId: room.sessionId,
        roomCode: room.roomCode,
        mode: room.engine.mode,
        phase: room.terminalStatus ?? room.engine.phase,
        status: room.terminalStatus ?? 'RUNNING',
        playerCount: room.engine.standings().length,
        connectedPlayers: room.sockets.size,
        connectedSpectators: room.spectators.size,
        hostActorId: room.hostActorId,
      });
    }

    for (const post of this.recoveredPostmatches.values()) {
      connectedSockets += post.sockets.size + post.spectators.size;
    }

    return {
      activeRooms,
      lobbyRooms: lobbyIds.size,
      postmatchRooms: this.recoveredPostmatches.size + retainedTerminal,
      connectedSockets,
      rooms,
    };
  }

  /** Load a RUNNING room into memory. Concurrent callers share one load. */
  /**
   * Push a fresh lobby snapshot to every socket parked in this lobby. Joins,
   * leaves and setting edits all go through here so the host never depends on
   * the client poll to notice a new player.
   */
  async notifyLobbyChanged(sessionId: string): Promise<void> {
    const playerSockets = this.lobbySockets.get(sessionId);
    const spectatorSockets = this.lobbySpectators.get(sessionId);
    if (
      (!playerSockets || playerSockets.size === 0) &&
      (!spectatorSockets || spectatorSockets.size === 0)
    ) {
      return;
    }
    const now = this.now();
    const members = await this.prisma.gameResult.findMany({
      where: { sessionId },
      select: { actorId: true, tokenHash: true },
    });
    const tokenByActor = new Map(members.map((member) => [member.actorId, member.tokenHash]));
    if (playerSockets) {
      for (const [actorId, socket] of playerSockets) {
        const tokenHash = tokenByActor.get(actorId);
        if (!tokenHash) continue;
        try {
          socket.emit('room:state', await getRoomState(this.prisma, sessionId, tokenHash, now));
        } catch {
          // The HTTP poll remains the fallback; never fail the caller here.
        }
      }
    }
    if (spectatorSockets) {
      let views = this.lobbySpectatorViews.get(sessionId);
      if (!views) {
        views = new Map<string, RoomStateView>();
        this.lobbySpectatorViews.set(sessionId, views);
      }
      for (const [actorId, socket] of spectatorSockets) {
        const tokenHash = tokenByActor.get(actorId);
        if (!tokenHash) continue;
        try {
          const view = await getRoomState(this.prisma, sessionId, tokenHash, now);
          views.set(actorId, view);
          socket.emit('room:state', view);
        } catch {
          // The HTTP poll remains the fallback; never fail the caller here.
        }
      }
    }
  }

  /** Move a connected lobby socket between player and spectator maps after role toggle. */
  syncLobbyParticipantRole(
    sessionId: string,
    actorId: string,
    nextRole: 'PLAYER' | 'SPECTATOR',
    view?: RoomStateView,
  ): void {
    if (nextRole === 'SPECTATOR') {
      const sock = this.lobbySockets.get(sessionId)?.get(actorId);
      if (sock) {
        this.lobbySockets.get(sessionId)?.delete(actorId);
        const spectators = this.lobbySpectators.get(sessionId) ?? new Map<string, RoomSocket>();
        spectators.set(actorId, sock);
        this.lobbySpectators.set(sessionId, spectators);
        this.socketOwner.set(sock, { sessionId, actorId, role: 'SPECTATOR' });
      }
      if (view) {
        const views = this.lobbySpectatorViews.get(sessionId) ?? new Map<string, RoomStateView>();
        views.set(actorId, view);
        this.lobbySpectatorViews.set(sessionId, views);
      }
      if (this.lobbyHostLosses.get(sessionId)?.actorId === actorId) {
        this.lobbyHostLosses.delete(sessionId);
      }
      return;
    }

    const specSock = this.lobbySpectators.get(sessionId)?.get(actorId);
    if (specSock) {
      this.lobbySpectators.get(sessionId)?.delete(actorId);
      this.lobbySpectatorViews.get(sessionId)?.delete(actorId);
      const players = this.lobbySockets.get(sessionId) ?? new Map<string, RoomSocket>();
      players.set(actorId, specSock);
      this.lobbySockets.set(sessionId, players);
      this.socketOwner.set(specSock, { sessionId, actorId, role: 'PLAYER' });
    }
    if (view && view.hostActorId) {
      this.lobbyHostActorIds.set(sessionId, view.hostActorId);
    }
  }

  async ensureRoom(sessionId: string, seed?: StartedRoomSeed): Promise<ActiveRoom | null> {
    const existing = this.rooms.get(sessionId);
    if (existing) return existing;

    const pending = this.initializations.get(sessionId);
    if (pending) return pending;

    if (seed && !this.closingDuringInit.has(sessionId)) {
      return this.publishSeededRoom(seed);
    }

    let shared: Promise<ActiveRoom | null>;
    shared = this.loadRoom(sessionId).finally(() => {
      if (this.initializations.get(sessionId) === shared) {
        this.initializations.delete(sessionId);
      }
      this.closingDuringInit.delete(sessionId);
    });
    this.initializations.set(sessionId, shared);
    return shared;
  }

  /**
   * Publish a freshly started room directly from the start transaction seed,
   * avoiding redundant database round-trips and starting the countdown only
   * once gameplay is actually loaded and ready.
   */
  private publishSeededRoom(seed: StartedRoomSeed): ActiveRoom {
    const raced = this.rooms.get(seed.sessionId);
    if (raced) return raced;
    if (seed.players.length < 2) {
      throw new EngineError(409, 'ROOM_NOT_ENOUGH_PLAYERS', 'The room needs at least two players.');
    }
    const now = this.now();
    const engineInput = {
      sessionId: seed.sessionId,
      players: seed.players.map((p) => ({ actorId: p.actorId, nickname: p.nickname })),
      items: seed.items,
      settings: seed.settings,
      startTime: now,
      rulesVersion: seed.rulesVersion,
      random: this.random,
      questionIds: this.questionIds,
    };
    const engine = seed.mode === 'PVP_SCORE_RACE'
      ? new ScoreRaceEngine(engineInput)
      : new SpeedEngine(engineInput);
    for (const player of seed.players) {
      if (isForfeitedReason(player.eliminationReason)) {
        engine.forfeitPlayer(player.actorId, player.eliminationReason!);
      }
    }
    const room: ActiveRoom = {
      sessionId: seed.sessionId,
      roomCode: seed.roomCode,
      hostActorId: seed.hostActorId,
      engine,
      sockets: new Map(),
      spectators: new Map(),
      disconnectCounts: new Map(seed.players.map((player) => [player.actorId, player.disconnectCount])),
      queue: Promise.resolve(),
      finalizing: false,
      finalized: false,
      terminalStatus: null,
      terminalAt: null,
      hostAbsentSince: null,
      postmatchChecking: false,
      postmatchDirty: false,
      hostTransferAttempted: false,
    };
    this.rooms.set(seed.sessionId, room);
    this.clearLobbyHostState(seed.sessionId);

    const pending = this.lobbySockets.get(seed.sessionId);
    if (pending) {
      for (const [actorId, socket] of pending) {
        room.sockets.set(actorId, socket);
        this.emitState(socket, actorId, room, now);
      }
      this.lobbySockets.delete(seed.sessionId);
    }
    const pendingSpectators = this.lobbySpectators.get(seed.sessionId);
    if (pendingSpectators) {
      for (const [actorId, socket] of pendingSpectators) {
        room.spectators.set(actorId, socket);
        const view = this.lobbySpectatorViews.get(seed.sessionId)?.get(actorId);
        if (view) socket.emit('room:state', this.watchState(room, view, now));
      }
      this.lobbySpectators.delete(seed.sessionId);
      this.lobbySpectatorViews.delete(seed.sessionId);
    }
    return room;
  }

  private async loadRoom(sessionId: string): Promise<ActiveRoom | null> {
    const session = await this.prisma.gameSession.findUnique({
      where: { id: sessionId },
      include: { results: true },
    });
    if (!session || session.kind !== 'ROOM' || session.status !== 'RUNNING') return null;
    const players = session.results
      .filter((result) => result.status === 'ACTIVE' && result.role === 'PLAYER')
      .map((result) => ({ actorId: result.actorId, nickname: result.nickname }));
    if (players.length < 2) {
      throw new EngineError(409, 'ROOM_NOT_ENOUGH_PLAYERS', 'The room needs at least two players.');
    }
    const settings = readRoomSettings(session);
    const engineInput = {
      sessionId,
      players,
      items: snapshotItems(session.snapshot),
      settings,
      startTime: session.startedAt?.getTime() ?? this.now(),
      rulesVersion: session.rulesVersion,
      random: this.random,
      questionIds: this.questionIds,
    };
    const engine = session.mode === 'PVP_SCORE_RACE'
      ? new ScoreRaceEngine(engineInput)
      : new SpeedEngine(engineInput);
    for (const result of session.results) {
      if (result.status === 'ACTIVE' && result.role === 'PLAYER' && isForfeitedReason(result.eliminationReason)) {
        engine.forfeitPlayer(result.actorId, result.eliminationReason!);
      }
    }

    // A cancellation/end can commit while the database read is in flight. Re-read
    // the lifecycle status and honor the close marker before publishing the room.
    const current = await this.prisma.gameSession.findUnique({
      where: { id: sessionId },
      select: { status: true },
    });
    if (
      !current ||
      current.status !== 'RUNNING' ||
      this.closingDuringInit.has(sessionId)
    ) {
      return null;
    }

    const raced = this.rooms.get(sessionId);
    if (raced) return raced;

    const room: ActiveRoom = {
      sessionId,
      roomCode: session.roomCode ?? '',
      hostActorId: session.hostActorId,
      engine,
      sockets: new Map(),
      spectators: new Map(),
      disconnectCounts: new Map(session.results.map((result) => [result.actorId, result.disconnectCount])),
      queue: Promise.resolve(),
      finalizing: false,
      finalized: false,
      terminalStatus: null,
      terminalAt: null,
      hostAbsentSince: null,
      postmatchChecking: false,
      postmatchDirty: false,
      hostTransferAttempted: false,
    };
    this.rooms.set(sessionId, room);

    const pending = this.lobbySockets.get(sessionId);
    if (pending) {
      for (const [actorId, socket] of pending) {
        room.sockets.set(actorId, socket);
        this.emitState(socket, actorId, room, this.now());
      }
      this.lobbySockets.delete(sessionId);
    }
    const pendingSpectators = this.lobbySpectators.get(sessionId);
    if (pendingSpectators) {
      for (const [actorId, socket] of pendingSpectators) {
        room.spectators.set(actorId, socket);
        const view = this.lobbySpectatorViews.get(sessionId)?.get(actorId);
        if (view) socket.emit('room:state', this.watchState(room, view, this.now()));
      }
      this.lobbySpectators.delete(sessionId);
      this.lobbySpectatorViews.delete(sessionId);
    }
    return room;
  }

  async attach(sessionId: string, tokenHash: string, socket: RoomSocket): Promise<void> {
    let view;
    try {
      view = await getRoomState(this.prisma, sessionId, tokenHash);
    } catch (err) {
      this.failSocket(socket, err);
      return;
    }
    const actorId = view.you.actorId;
    if (view.status !== 'LOBBY') this.clearLobbyHostState(sessionId);
    if (this.isRevoked(sessionId, actorId)) {
      this.failSocket(socket, new EngineError(403, 'NOT_ATTACHED', 'This credential was revoked.'));
      return;
    }

    const forfeited = isForfeitedReason(view.players.find((player) => player.actorId === actorId)?.eliminationReason);
    if (view.you.role === 'SPECTATOR' || forfeited) {
      await this.attachSpectator(sessionId, actorId, socket, view);
      const count = view.players.find((player) => player.actorId === actorId)?.disconnectCount ?? 0;
      if (count >= 3) socket.emit('room:disconnect:warning', { disconnectCount: count, remaining: 0, forfeited: true });
      return;
    }

    if (view.status === 'CANCELLED' || view.status === 'FINISHED') {
      if (this.attachToRetainedTerminal(sessionId, actorId, socket, view)) return;
      if (view.status === 'FINISHED' && this.attachRecoveredPostmatch(view, socket)) return;
      const state = view.status === 'CANCELLED'
        ? this.cancelledStateFromView(view, this.now())
        : view;
      socket.emit('room:attached', { sessionId, roomCode: view.roomCode, state });
      socket.emit('room:ended', { sessionId, status: view.status, state });
      socket.emit('room:state', state);
      this.scheduleDisconnect(socket);
      return;
    }
    if (view.status === 'FINALIZING') {
      const retained = this.rooms.get(sessionId);
      if (retained) {
        this.replaceSocket(sessionId, actorId, socket);
        retained.sockets.set(actorId, socket);
        this.socketOwner.set(socket, { sessionId, actorId });
        socket.emit('room:attached', { sessionId, roomCode: view.roomCode, state: view });
        socket.emit('room:state', view);
        return;
      }
      socket.emit('room:state', view);
      this.scheduleDisconnect(socket);
      return;
    }

    if (view.status === 'LOBBY') {
      this.replaceSocket(sessionId, actorId, socket);
      const pending = this.lobbySockets.get(sessionId) ?? new Map<string, RoomSocket>();
      pending.set(actorId, socket);
      this.lobbySockets.set(sessionId, pending);
      this.lobbyHostActorIds.set(sessionId, view.hostActorId);
      if (actorId === view.hostActorId && this.lobbyHostLosses.get(sessionId)?.actorId === actorId) {
        this.lobbyHostLosses.delete(sessionId);
      }
      this.socketOwner.set(socket, { sessionId, actorId });
      const hostMembership = view.players.find((player) => player.actorId === view.hostActorId);
      if (this.lobbyHostLosses.get(sessionId)?.actorId === view.hostActorId || hostMembership?.status === 'ABANDONED') {
        void this.transferLobbyHostIfConfirmed(sessionId, view.hostActorId).catch((err) => this.onFinalizeError?.(err));
      }
      socket.emit('room:attached', { sessionId, roomCode: view.roomCode, state: view });
      return;
    }
    this.replaceSocket(sessionId, actorId, socket);
    let room: ActiveRoom | null | undefined = this.rooms.get(sessionId);
    const neededInit = !room;
    if (!room) {
      // Park the socket while the room is loaded. A leave/cancel can revoke it
      // during this await; authority is checked again before publishing it.
      const pending = this.lobbySockets.get(sessionId) ?? new Map<string, RoomSocket>();
      pending.set(actorId, socket);
      this.lobbySockets.set(sessionId, pending);
      this.socketOwner.set(socket, { sessionId, actorId });
      try {
        room = await this.ensureRoom(sessionId);
      } catch (err) {
        pending.delete(actorId);
        this.failSocket(socket, err);
        return;
      }
    }

    if (this.isRevoked(sessionId, actorId)) {
      this.lobbySockets.get(sessionId)?.delete(actorId);
      this.failSocket(socket, new EngineError(403, 'NOT_ATTACHED', 'This credential was revoked.'));
      return;
    }

    // Reauthorize only when initialization awaited a DB load: if the room was
    // already in memory, `view` was just fetched with zero awaits in between.
    let currentView: Awaited<ReturnType<typeof getRoomState>> = view;
    if (neededInit) {
      try {
        currentView = await getRoomState(this.prisma, sessionId, tokenHash);
      } catch (err) {
        this.lobbySockets.get(sessionId)?.delete(actorId);
        this.failSocket(socket, err);
        return;
      }
    }
    if (this.isRevoked(sessionId, actorId)) {
      this.lobbySockets.get(sessionId)?.delete(actorId);
      this.failSocket(socket, new EngineError(403, 'NOT_ATTACHED', 'This credential was revoked.'));
      return;
    }
    // The database read can have started before closeRoom. The in-memory
    // terminal marker wins over that stale view when publishing an attachment.
    const terminalStatus = this.rooms.get(sessionId)?.terminalStatus;
    if (terminalStatus) currentView = { ...currentView, status: terminalStatus };
    if (currentView.status === 'CANCELLED' || currentView.status === 'FINISHED') {
      this.lobbySockets.get(sessionId)?.delete(actorId);
      if (this.attachToRetainedTerminal(sessionId, actorId, socket, currentView)) return;
      if (currentView.status === 'FINISHED' && this.attachRecoveredPostmatch(currentView, socket)) return;
      const state = currentView.status === 'CANCELLED'
        ? this.cancelledStateFromView(currentView, this.now())
        : currentView;
      socket.emit('room:attached', { sessionId, roomCode: currentView.roomCode, state });
      socket.emit('room:ended', { sessionId, status: currentView.status, state });
      socket.emit('room:state', state);
      this.scheduleDisconnect(socket);
      return;
    }
    if (currentView.status === 'FINALIZING') {
      const retained = this.rooms.get(sessionId);
      this.lobbySockets.get(sessionId)?.delete(actorId);
      if (retained) {
        this.replaceSocket(sessionId, actorId, socket);
        retained.sockets.set(actorId, socket);
        this.socketOwner.set(socket, { sessionId, actorId });
        socket.emit('room:attached', { sessionId, roomCode: currentView.roomCode, state: currentView });
        socket.emit('room:state', currentView);
      } else {
        socket.emit('room:state', currentView);
        this.scheduleDisconnect(socket);
      }
      return;
    }
    if (!room) {
      this.lobbySockets.get(sessionId)?.delete(actorId);
      socket.emit('room:ended', { sessionId, status: currentView.status, state: currentView });
      this.scheduleDisconnect(socket);
      return;
    }

    this.lobbySockets.get(sessionId)?.delete(actorId);
    this.replaceSocket(sessionId, actorId, socket);
    room.sockets.set(actorId, socket);
    this.socketOwner.set(socket, { sessionId, actorId });
    this.emitState(socket, actorId, room, this.now());
    const persistedDisconnectCount = currentView.players.find((p) => p.actorId === actorId)?.disconnectCount ?? 0;
    const disconnectCount = Math.max(room.disconnectCounts.get(actorId) ?? 0, persistedDisconnectCount);
    room.disconnectCounts.set(actorId, disconnectCount);
    if (disconnectCount > 0) socket.emit('room:disconnect:warning', { disconnectCount, remaining: Math.max(0, 3 - disconnectCount), reconnected: true });
    this.broadcastPlayerProgress(room, this.now());
    this.broadcastWatch(room, this.now());
    socket.emit('room:attached', {
      sessionId,
      roomCode: room.roomCode,
      state: this.playerState(room, actorId, this.now()),
    });
  }

  private cancelledStateFromView(
    view: Awaited<ReturnType<typeof getRoomState>>,
    now: number,
  ): CancelledRoomState {
    return {
      sessionId: view.sessionId,
      mode: view.mode,
      rulesVersion: view.rulesVersion,
      status: 'CANCELLED',
      phase: 'CANCELLED',
      stateVersion: 0,
      serverNow: now,
      question: null,
      standings: null,
      roundResult: null,
      endedBy: view.endedBy ?? 'HOST',
      endReason: view.endReason ?? null,
      you: { actorId: view.you.actorId, nickname: view.you.nickname },
    };
  }

  private async attachSpectator(sessionId: string, actorId: string, socket: RoomSocket,
    view: Awaited<ReturnType<typeof getRoomState>>): Promise<void> {
    const prior = this.rooms.get(sessionId) ?? this.recoveredPostmatches.get(sessionId);
    let room = prior;
    if (view.status === 'RUNNING' && !room) {
      try { room = await this.ensureRoom(sessionId) ?? undefined; }
      catch (err) { this.failSocket(socket, err); return; }
    }
    if (view.status === 'LOBBY') {
      this.replaceSocket(sessionId, actorId, socket, 'SPECTATOR');
      const pending = this.lobbySpectators.get(sessionId) ?? new Map<string, RoomSocket>();
      pending.set(actorId, socket);
      this.lobbySpectators.set(sessionId, pending);
      const views = this.lobbySpectatorViews.get(sessionId) ?? new Map<string, RoomStateView>();
      views.set(actorId, view);
      this.lobbySpectatorViews.set(sessionId, views);
      this.socketOwner.set(socket, { sessionId, actorId, role: 'SPECTATOR' });
      socket.emit('room:attached', { sessionId, roomCode: view.roomCode, state: view });
      socket.emit('room:state', view);
      return;
    }
    if (room && !('engine' in room) && view.status === 'FINISHED') {
      this.replaceSocket(sessionId, actorId, socket, 'SPECTATOR');
      room.spectators.set(actorId, socket);
      this.socketOwner.set(socket, { sessionId, actorId, role: 'SPECTATOR' });
      const state = this.watchStateFromView(view, this.now());
      socket.emit('room:attached', { sessionId, roomCode: view.roomCode, state });
      socket.emit('room:ended', { sessionId, status: 'FINISHED', state });
      socket.emit('room:state', state);
      this.queuePostmatch(room);
      return;
    }
    if (view.status === 'FINISHED' && !room) {
      const finishedAt = view.finishedAt ? Date.parse(view.finishedAt) : NaN;
      if (Number.isFinite(finishedAt) && this.now() - finishedAt < POSTMATCH_RETENTION_MS) {
        let recovered = this.recoveredPostmatches.get(sessionId);
        if (!recovered) {
          recovered = { sessionId, terminalStatus: 'FINISHED', terminalAt: finishedAt, sockets: new Map(), spectators: new Map(),
            queue: Promise.resolve(), hostAbsentSince: null, postmatchChecking: false, postmatchDirty: false, hostTransferAttempted: false };
          this.recoveredPostmatches.set(sessionId, recovered);
        }
        this.replaceSocket(sessionId, actorId, socket, 'SPECTATOR');
        recovered.spectators.set(actorId, socket);
        this.socketOwner.set(socket, { sessionId, actorId, role: 'SPECTATOR' });
        const state = this.watchStateFromView(view, this.now());
        socket.emit('room:attached', { sessionId, roomCode: view.roomCode, state });
        socket.emit('room:ended', { sessionId, status: 'FINISHED', state });
        socket.emit('room:state', state);
        this.queuePostmatch(recovered);
        return;
      }
    }
    if (room && 'engine' in room) {
      this.replaceSocket(sessionId, actorId, socket, 'SPECTATOR');
      room.spectators.set(actorId, socket);
      this.socketOwner.set(socket, { sessionId, actorId, role: 'SPECTATOR' });
      const state = this.watchState(room, view, this.now());
      socket.emit('room:attached', { sessionId, roomCode: view.roomCode, state });
      socket.emit('room:state', state);
      if (view.status === 'FINISHED' || view.status === 'CANCELLED') socket.emit('room:ended', { sessionId, status: view.status, state });
      return;
    }
    const state = this.watchStateFromView(view, this.now());
    socket.emit('room:attached', { sessionId, roomCode: view.roomCode, state });
    socket.emit('room:state', state);
    if (view.status === 'FINISHED' || view.status === 'CANCELLED') {
      socket.emit('room:ended', { sessionId, status: view.status, state });
      this.scheduleDisconnect(socket);
    }
  }

  private watchState(room: ActiveRoom, view: RoomStateView, now: number): unknown {
    const base = room.engine.watchState(now);
    const live = new Map(base.standings.map((standing) => [standing.actorId, standing]));
    const isFinished = room.terminalStatus === 'FINISHED';
    const isCancelled = room.terminalStatus === 'CANCELLED';
    return {
      ...base,
      readOnly: true,
      hostActorId: room.hostActorId,
      status: room.terminalStatus ?? view.status,
      phase: room.terminalStatus ?? room.engine.phase,
      ...(isCancelled ? { endedBy: room.endedBy ?? 'HOST', endReason: room.endReason ?? null } : {}),
      you: {
        ...view.you,
        isHost: isFinished
          ? view.you.actorId === room.hostActorId
          : view.you.role === 'PLAYER' && view.you.actorId === room.hostActorId,
      },
      players: view.players.map((p) => {
        const standing = live.get(p.actorId);
        const disconnectCount = room.disconnectCounts.get(p.actorId) ?? p.disconnectCount;
        const forfeitReason = standing?.forfeitReason ?? p.eliminationReason ?? null;
        const forfeited = Boolean(forfeitReason) || isForfeitedReason(p.eliminationReason) || disconnectCount >= 3;
        return {
          actorId: p.actorId,
          nickname: p.nickname,
          isHost: isFinished
            ? p.actorId === room.hostActorId
            : p.role === 'PLAYER' && p.actorId === room.hostActorId,
          score: standing?.score ?? p.score,
          eliminated: standing?.eliminated ?? p.eliminated,
          status: p.status,
          role: p.role,
          connected: p.role === 'SPECTATOR'
            ? room.spectators.has(p.actorId)
            : room.sockets.has(p.actorId) || (forfeited && room.spectators.has(p.actorId)),
          forfeited,
          forfeitReason,
          disconnectCount,
          maxStreak: standing?.maxStreak ?? p.maxStreak,
          finalHp: standing?.hp ?? p.finalHp,
        };
      }),
    };
  }

  private watchStateFromView(view: RoomStateView, now: number): unknown {
    const retained = this.rooms.get(view.sessionId);
    const postmatch = this.recoveredPostmatches.get(view.sessionId);
    const playerSockets = retained?.sockets ?? postmatch?.sockets;
    const watcherSockets = retained?.spectators ?? postmatch?.spectators;
    const lobbyPlayers = this.lobbySockets.get(view.sessionId);
    const lobbyWatchers = this.lobbySpectators.get(view.sessionId);
    const disconnectCounts = retained?.disconnectCounts;
    const hostActorId = retained?.hostActorId ?? view.hostActorId;
    return {
      sessionId: view.sessionId,
      roomCode: view.roomCode,
      playsetId: view.playsetId,
      playsetTitle: view.playsetTitle,
      capacity: view.capacity,
      settings: view.settings,
      mode: view.mode,
      rulesVersion: view.rulesVersion,
      readOnly: true,
      hostActorId,
      status: view.status,
      phase: view.phase,
      ...(view.status === 'CANCELLED' ? { endedBy: view.endedBy ?? 'HOST', endReason: view.endReason ?? null } : {}),
      serverNow: now,
      stateVersion: 0,
      roundNumber: 0,
      totalRounds: 0,
      roundClosesAt: null,
      matchEndsAt: null,
      phaseEndsAt: null,
      question: null,
      standings: view.players.filter((p) => p.role === 'PLAYER').map((p) => ({
        actorId: p.actorId,
        nickname: p.nickname,
        score: p.score,
        eliminated: p.eliminated,
        maxStreak: p.maxStreak,
        finalHp: p.finalHp,
      })),
      you: {
        ...view.you,
        isHost:
          view.status === 'LOBBY' || view.status === 'FINISHED'
            ? view.you.actorId === hostActorId
            : view.you.role === 'PLAYER' && view.you.actorId === hostActorId,
      },
      players: view.players.map((p) => {
        const disconnectCount = disconnectCounts?.get(p.actorId) ?? p.disconnectCount;
        const forfeited = isForfeitedReason(p.eliminationReason) || disconnectCount >= 3;
        return {
          actorId: p.actorId,
          nickname: p.nickname,
          isHost:
            view.status === 'LOBBY' || view.status === 'FINISHED'
              ? p.actorId === hostActorId
              : p.role === 'PLAYER' && p.actorId === hostActorId,
          score: p.score,
          eliminated: p.eliminated,
          status: p.status,
          role: p.role,
          disconnectCount,
          connected: p.role === 'SPECTATOR'
            ? (watcherSockets?.has(p.actorId) ?? lobbyWatchers?.has(p.actorId) ?? false)
            : (playerSockets?.has(p.actorId) ?? lobbyPlayers?.has(p.actorId) ?? false) || (forfeited && (watcherSockets?.has(p.actorId) ?? false)),
          forfeited,
          forfeitReason: p.eliminationReason,
          maxStreak: p.maxStreak,
          finalHp: p.finalHp,
        };
      }),
    };
  }

  private attachToRetainedTerminal(
    sessionId: string,
    actorId: string,
    socket: RoomSocket,
    view: Awaited<ReturnType<typeof getRoomState>>,
  ): boolean {
    const retained = this.rooms.get(sessionId);
    const now = this.now();
    if (!retained || retained.terminalAt === null) return false;
    if (now - retained.terminalAt >= (retained.terminalStatus === 'FINISHED' ? POSTMATCH_RETENTION_MS : this.retryWindowMs)) {
      this.cleanupRetiredRoom(sessionId, retained, now);
      return false;
    }
    if (this.isRevoked(sessionId, actorId)) return false;

    this.replaceSocket(sessionId, actorId, socket);
    retained.sockets.set(actorId, socket);
    this.socketOwner.set(socket, { sessionId, actorId });
    const state = this.stateForInternal(retained, actorId, now);
    socket.emit('room:attached', { sessionId, roomCode: view.roomCode, state });
    socket.emit('room:ended', {
      sessionId,
      status: view.status,
      ...(view.status === 'FINISHED' ? { standings: retained.engine.standings() } : {}),
      finishedAt: view.finishedAt,
      serverNow: now,
      state,
    });
    socket.emit('room:state', state);
    if (retained.terminalStatus === 'FINISHED') { retained.hostTransferAttempted = false; this.queuePostmatch(retained); }
    return true;
  }

  private attachRecoveredPostmatch(view: RoomStateView, socket: RoomSocket): boolean {
    const finishedAt = view.finishedAt ? Date.parse(view.finishedAt) : NaN;
    const now = this.now();
    if (!Number.isFinite(finishedAt) || now - finishedAt >= POSTMATCH_RETENTION_MS) return false;
    let room = this.recoveredPostmatches.get(view.sessionId);
    if (!room) {
      room = { sessionId: view.sessionId, terminalStatus: 'FINISHED', terminalAt: finishedAt,
        sockets: new Map(), spectators: new Map(), queue: Promise.resolve(), hostAbsentSince: null,
        postmatchChecking: false, postmatchDirty: false, hostTransferAttempted: false };
      this.recoveredPostmatches.set(view.sessionId, room);
    }
    const actorId = view.you.actorId;
    this.replaceSocket(view.sessionId, actorId, socket);
    room.sockets.set(actorId, socket);
    this.socketOwner.set(socket, { sessionId: view.sessionId, actorId });
    socket.emit('room:attached', { sessionId: view.sessionId, roomCode: view.roomCode, state: view });
    socket.emit('room:ended', { sessionId: view.sessionId, status: 'FINISHED', state: view });
    socket.emit('room:state', view);
    room.hostTransferAttempted = false;
    this.queuePostmatch(room);
    return true;
  }

  detach(socket: RoomSocket): void {
    const owner = this.socketOwner.get(socket);
    if (!owner) return;
    const room = this.rooms.get(owner.sessionId) ?? this.recoveredPostmatches.get(owner.sessionId);
    if (owner.role === 'SPECTATOR') {
      if (room?.spectators.get(owner.actorId) === socket) {
        room.spectators.delete(owner.actorId);
        if (room.terminalStatus === 'FINISHED' && !this.stopping) { room.hostTransferAttempted = false; this.queuePostmatch(room); }
      }
      if (this.lobbySpectators.get(owner.sessionId)?.get(owner.actorId) === socket) {
        this.lobbySpectators.get(owner.sessionId)?.delete(owner.actorId);
        this.lobbySpectatorViews.get(owner.sessionId)?.delete(owner.actorId);
      }
      this.socketOwner.delete(socket);
      return;
    }
    if (room?.sockets.get(owner.actorId) === socket) {
      room.sockets.delete(owner.actorId);
      if ('engine' in room && room.terminalStatus === null && !this.stopping) this.broadcastPlayerProgress(room, this.now());
      if ('engine' in room && !this.stopping) this.broadcastWatch(room, this.now());
      if ('engine' in room && room.terminalStatus === null && !this.stopping) {
        void this.enqueue(room as ActiveRoom, async () => {
          if (this.stopping || this.rooms.get(owner.sessionId) !== room) return;
          const current = await this.prisma.gameSession.findUnique({ where: { id: owner.sessionId }, select: { status: true } });
          if (this.stopping || current?.status !== 'RUNNING') return;
          const count = await recordDisconnect(this.prisma, owner.sessionId, owner.actorId, this.now());
          if (count !== null) {
            (room as ActiveRoom).disconnectCounts.set(owner.actorId, count);
            const warning = { sessionId: owner.sessionId, actorId: owner.actorId, disconnectCount: count, remaining: Math.max(0, 3 - count), serverNow: this.now() };
            for (const playerSocket of (room as ActiveRoom).sockets.values()) playerSocket.emit('room:disconnect:warning', warning);
            (room as ActiveRoom).sockets.get(owner.actorId)?.emit('room:disconnect:warning', { ...warning, reconnected: true });
            this.broadcastWatch(room as ActiveRoom, this.now());
            if (count >= 3) await this.forfeitDisconnected(room as ActiveRoom, owner.actorId, this.now());
          }
        }).catch((err) => this.onFinalizeError?.(err));
      }
      if (room.terminalStatus === 'FINISHED' && !this.stopping) { room.hostTransferAttempted = false; this.queuePostmatch(room); }
    }
    const pending = this.lobbySockets.get(owner.sessionId);
    if (pending?.get(owner.actorId) === socket) {
      pending.delete(owner.actorId);
      const confirmedHostLoss = this.lobbyHostActorIds.get(owner.sessionId) === owner.actorId;
      if (confirmedHostLoss) this.lobbyHostLosses.set(owner.sessionId, { actorId: owner.actorId, at: this.now() });
      // Replacements and running-room initialization are not lobby departures.
      if (!this.stopping && !room && !this.initializations.has(owner.sessionId)) {
        void Promise.resolve().then(async () => {
          if (this.lobbySockets.get(owner.sessionId)?.has(owner.actorId)) return;
          if (await cancelSoleDisconnectedLobby(this.prisma, owner.sessionId, owner.actorId, this.now())) {
            this.closeRoom(owner.sessionId, 'CANCELLED');
          } else if (confirmedHostLoss) {
            await this.transferLobbyHostIfConfirmed(owner.sessionId, owner.actorId);
          }
        }).catch((err) => this.onFinalizeError?.(err));
      }
      if (pending.size === 0 && !this.lobbyHostLosses.has(owner.sessionId)) this.lobbyHostActorIds.delete(owner.sessionId);
    }
    this.socketOwner.delete(socket);
  }

  private async forfeitDisconnected(room: ActiveRoom, actorId: string, now: number): Promise<void> {
    if (!await markDisconnectForfeit(this.prisma, room.sessionId, actorId, now)) return;
    room.engine.forfeitPlayer(actorId, 'DISCONNECT_FORFEIT');
    const lateSocket = room.sockets.get(actorId);
    if (lateSocket) {
      room.sockets.delete(actorId);
      room.spectators.set(actorId, lateSocket);
      this.socketOwner.set(lateSocket, { sessionId: room.sessionId, actorId, role: 'SPECTATOR' });
      lateSocket.emit('room:disconnect:warning', { disconnectCount: room.disconnectCounts.get(actorId) ?? 3, remaining: 0, forfeited: true });
      lateSocket.emit('room:state', this.spectatorEngineState(room, now, actorId));
    }
    const payload = { sessionId: room.sessionId, actorId, reason: 'DISCONNECT_FORFEIT', serverNow: now };
    for (const socket of room.sockets.values()) socket.emit('room:player:forfeited', payload);
    this.broadcastState(room, now, 'room:state');
    this.broadcastStandings(room, now);
    this.broadcastWatch(room, now);
  }

  /**
   * Apply a committed voluntary "Leave match" forfeit in the live room runtime.
   * Keeps the player's socket connected as a room watcher until the match finishes
   * so they stay in the room for the next match. Host ownership is NOT changed.
   */
  async leaveMatchActor(sessionId: string, actorId: string): Promise<void> {
    const room = this.rooms.get(sessionId);
    if (!room || room.terminalStatus !== null) return;
    await this.enqueue(room, async () => {
      if (this.rooms.get(sessionId) !== room || room.terminalStatus !== null) return;
      const now = this.now();
      if (room.engine.standings().some((player) => player.actorId === actorId)) {
        room.engine.forfeitPlayer(actorId, 'MATCH_LEFT');
      }
      const socket = room.sockets.get(actorId);
      if (socket) {
        room.sockets.delete(actorId);
        room.spectators.set(actorId, socket);
        this.socketOwner.set(socket, { sessionId: room.sessionId, actorId, role: 'SPECTATOR' });
        socket.emit('room:state', this.spectatorEngineState(room, now, actorId));
      }
      const payload = {
        sessionId: room.sessionId,
        actorId,
        reason: 'MATCH_LEFT',
        hostActorId: room.hostActorId,
        serverNow: now,
      };
      for (const playerSocket of room.sockets.values()) playerSocket.emit('room:player:forfeited', payload);
      for (const watcherSocket of room.spectators.values()) watcherSocket.emit('room:player:forfeited', payload);

      if (room.engine.mode !== 'PVP_SCORE_RACE') {
        for (const event of room.engine.revealWhenAllEligibleAnswered(now)) {
          await this.publishEvent(room, event, now);
        }
      }
      for (const event of room.engine.finishWhenAllEliminated(now)) {
        await this.publishEvent(room, event, now);
      }
      if (room.terminalStatus === null) {
        this.broadcastState(room, now, 'room:state');
        this.broadcastStandings(room, now);
        this.broadcastWatch(room, now);
      }
    });
  }

  /**
   * Disconnect a departing host who left an active room and immediately notify
   * all remaining players and spectators of the new host so the match continues
   * running and the new host can manage the room and rematch.
   */
  async handleHostLeaveRunning(sessionId: string, actorId: string, nextHostActorId: string): Promise<void> {
    this.disconnectActor(sessionId, actorId);
    const room = this.rooms.get(sessionId);
    if (!room) {
      const recovered = this.recoveredPostmatches.get(sessionId);
      if (recovered) {
        const transferPayload = {
          sessionId,
          previousHostActorId: actorId,
          hostActorId: nextHostActorId,
          hostNickname: null,
          serverNow: this.now(),
        };
        for (const playerSocket of recovered.sockets.values()) {
          playerSocket.emit('room:host:transferred', transferPayload);
        }
        for (const watcherSocket of recovered.spectators.values()) {
          watcherSocket.emit('room:host:transferred', transferPayload);
        }
        recovered.hostTransferAttempted = false;
        this.queuePostmatch(recovered);
      }
      return;
    }
    await this.enqueue(room, async () => {
      if (this.rooms.get(sessionId) !== room) return;
      const now = this.now();
      room.hostActorId = nextHostActorId;
      const nextHost = room.engine.standings().find((player) => player.actorId === nextHostActorId);
      const transferPayload = {
        sessionId: room.sessionId,
        previousHostActorId: actorId,
        hostActorId: nextHostActorId,
        hostNickname: nextHost?.nickname ?? null,
        serverNow: now,
      };
      for (const playerSocket of room.sockets.values()) {
        playerSocket.emit('room:host:transferred', transferPayload);
      }
      for (const watcherSocket of room.spectators.values()) {
        watcherSocket.emit('room:host:transferred', transferPayload);
      }

      if (room.terminalStatus === null) {
        if (room.engine.mode !== 'PVP_SCORE_RACE') {
          for (const event of room.engine.revealWhenAllEligibleAnswered(now)) {
            await this.publishEvent(room, event, now);
          }
        }
        for (const event of room.engine.finishWhenAllEliminated(now)) {
          await this.publishEvent(room, event, now);
        }
      }
      if (room.terminalStatus === null) {
        this.broadcastState(room, now, 'room:state');
        this.broadcastStandings(room, now);
        for (const [watcherId, watcherSocket] of room.spectators) {
          watcherSocket.emit('room:state', this.spectatorEngineState(room, now, watcherId));
        }
      }
    });
  }

  /** Revoke runtime/socket/receipt authority immediately (leave/kick). */
  disconnectActor(
    sessionId: string,
    actorId: string,
    options?: { kickedBy?: 'HOST' | 'ADMIN'; reason?: string | null },
  ): void {
    const kickedBy = options?.kickedBy ?? 'HOST';
    const reason = options?.reason?.trim() || null;
    const errorPayload = {
      code: 'REMOVED_FROM_ROOM',
      kickedBy,
      reason,
      message:
        kickedBy === 'ADMIN'
          ? reason
            ? `You were removed from the room by an administrator. Reason: ${reason}`
            : 'You were removed from the room by an administrator.'
          : 'You were removed from the room by the host.',
    };
    this.revokedActors.set(this.actorKey(sessionId, actorId), this.now());
    const room = this.rooms.get(sessionId);
    if (room) {
      const socket = room.sockets.get(actorId);
      const watcher = room.spectators.get(actorId);
      room.sockets.delete(actorId);
      room.spectators.delete(actorId);
      if (room.terminalStatus !== 'FINISHED' && room.engine.standings().some((player) => player.actorId === actorId)) room.engine.removePlayer(actorId);
      if (room.terminalStatus === 'FINISHED') { room.hostTransferAttempted = false; this.queuePostmatch(room); }
      if (socket) {
        socket.emit('room:error', errorPayload);
        socket.disconnect(true);
      }
      if (watcher && watcher !== socket) {
        watcher.emit('room:error', errorPayload);
        watcher.disconnect(true);
      }
    }
    const recovered = this.recoveredPostmatches.get(sessionId);
    const recoveredSocket = recovered?.sockets.get(actorId);
    const recoveredWatcher = recovered?.spectators.get(actorId);
    if (recovered && recoveredSocket) {
      recovered.sockets.delete(actorId);
      recovered.hostTransferAttempted = false;
      this.queuePostmatch(recovered);
      recoveredSocket.emit('room:error', errorPayload);
      recoveredSocket.disconnect(true);
    }
    if (recovered && recoveredWatcher) {
      recovered.spectators.delete(actorId);
      recovered.hostTransferAttempted = false;
      this.queuePostmatch(recovered);
      recoveredWatcher.emit('room:error', errorPayload);
      recoveredWatcher.disconnect(true);
    }
    const pending = this.lobbySockets.get(sessionId);
    const pendingSocket = pending?.get(actorId);
    if (pendingSocket) {
      pending?.delete(actorId);
      pendingSocket.emit('room:error', errorPayload);
      pendingSocket.disconnect(true);
    }
    const pendingSpectator = this.lobbySpectators.get(sessionId)?.get(actorId);
    if (pendingSpectator) {
      this.lobbySpectators.get(sessionId)?.delete(actorId);
      this.lobbySpectatorViews.get(sessionId)?.delete(actorId);
      pendingSpectator.emit('room:error', errorPayload);
      pendingSpectator.disconnect(true);
    }
  }

  private async transferLobbyHostIfConfirmed(sessionId: string, hostActorId: string): Promise<void> {
    const initialConnected = new Set(this.lobbySockets.get(sessionId)?.keys() ?? []);
    const successor = await transferLobbyHost(
      this.prisma,
      sessionId,
      initialConnected,
      this.now(),
      () => ({
        connectedPlayerActorIds: new Set(this.lobbySockets.get(sessionId)?.keys() ?? []),
        confirmedAbsentHostActorId: this.lobbyHostLosses.get(sessionId)?.actorId === hostActorId
          ? hostActorId
          : null,
      }),
    );
    if (!successor) return;
    this.lobbyHostActorIds.set(sessionId, successor);
    if (this.lobbyHostLosses.get(sessionId)?.actorId === hostActorId) this.lobbyHostLosses.delete(sessionId);
    const payload = { sessionId, previousHostActorId: hostActorId, hostActorId: successor, serverNow: this.now() };
    for (const socket of this.lobbySockets.get(sessionId)?.values() ?? []) {
      socket.emit('room:host:transferred', payload);
    }
    for (const socket of this.lobbySpectators.get(sessionId)?.values() ?? []) {
      socket.emit('room:host:transferred', payload);
    }
    await this.notifyLobbyChanged(sessionId);
  }

  /** Update runtime lobby host tracking and notify all lobby sockets after manual transfer. */
  async notifyLobbyHostTransferred(
    sessionId: string,
    previousHostActorId: string,
    hostActorId: string,
    hostNickname: string | null = null,
  ): Promise<void> {
    this.lobbyHostActorIds.set(sessionId, hostActorId);
    this.lobbyHostLosses.delete(sessionId);
    const payload = {
      sessionId,
      previousHostActorId,
      hostActorId,
      hostNickname,
      serverNow: this.now(),
    };
    for (const socket of this.lobbySockets.get(sessionId)?.values() ?? []) {
      socket.emit('room:host:transferred', payload);
    }
    for (const socket of this.lobbySpectators.get(sessionId)?.values() ?? []) {
      socket.emit('room:host:transferred', payload);
    }
    await this.notifyLobbyChanged(sessionId);
  }

  private clearLobbyHostState(sessionId: string): void {
    this.lobbyHostActorIds.delete(sessionId);
    this.lobbyHostLosses.delete(sessionId);
  }

  private pruneLobbyHostLosses(now: number): void {
    for (const [sessionId, loss] of this.lobbyHostLosses) {
      if (now - loss.at < LOBBY_TTL_MS) continue;
      this.lobbyHostLosses.delete(sessionId);
      this.lobbyHostActorIds.delete(sessionId);
    }
  }

  /** Notify the runtime after an HTTP lobby leave has committed. */
  async notifyLobbyLeave(sessionId: string, actorId: string): Promise<void> {
    // A player leaving is only a host-loss signal when that player is the
    // runtime's last known host. Persisted ABANDONED status handles explicit
    // host leave when this process has not tracked any lobby sockets.
    if (this.lobbyHostActorIds.get(sessionId) === actorId) {
      this.lobbyHostLosses.set(sessionId, { actorId, at: this.now() });
    }
    const socket = this.lobbySockets.get(sessionId)?.get(actorId);
    if (socket) {
      this.lobbySockets.get(sessionId)?.delete(actorId);
      this.socketOwner.delete(socket);
      socket.disconnect(true);
    }
    await this.transferLobbyHostIfConfirmed(sessionId, actorId);
  }

  leavePostmatchActor(sessionId: string, actorId: string): void {
    this.disconnectActor(sessionId, actorId);
  }

  /** Close a room after HTTP cancellation/end. */
  closeRoom(
    sessionId: string,
    status: 'CANCELLED' | 'FINISHED' = 'CANCELLED',
    meta?: { endedBy?: RoomEndedBy; endReason?: string | null },
  ): void {
    const endedBy = status === 'CANCELLED' ? (meta?.endedBy ?? 'HOST') : undefined;
    const endReason = meta?.endReason?.trim() || null;
    this.clearLobbyHostState(sessionId);
    if (this.initializations.has(sessionId)) {
      // The DB lifecycle change is already committed; prevent a late load from
      // publishing the room after this close.
      this.closingDuringInit.add(sessionId);
    }
    const room = this.rooms.get(sessionId);
    if (room && room.terminalAt === null) {
      if (status === 'FINISHED') this.flushStandings(room);
      else this.cancelStandings(room);
      // Keep the terminal room and sockets for the bounded receipt-retry window.
      // New submissions are rejected by `answer()`; receipts remain readable.
      room.terminalStatus = status;
      room.terminalAt = this.now();
      if (endedBy) room.endedBy = endedBy;
      if (endReason !== undefined) room.endReason = endReason;
      const now = this.now();
      for (const [actorId, socket] of room.sockets) {
        try {
          const state = this.stateForInternal(room, actorId, now);
          socket.emit('room:ended', {
            sessionId,
            status,
            ...(endedBy ? { endedBy, endReason } : {}),
            state,
            serverNow: now,
          });
          socket.emit('room:state', state);
        } catch {
          // Removed actors are disconnected separately.
        }
      }
      for (const [actorId, socket] of room.spectators) {
        const state = this.spectatorEngineState(room, now, actorId);
        socket.emit('room:ended', {
          sessionId,
          status,
          ...(endedBy ? { endedBy, endReason } : {}),
          state,
        });
        socket.emit('room:state', state);
      }
      const watchTimer = this.watchTimers.get(room);
      if (watchTimer) { clearTimeout(watchTimer); this.watchTimers.delete(room); }
      if (status === 'FINISHED') this.queuePostmatch(room);
    }
    const pending = this.lobbySockets.get(sessionId);
    if (pending) {
      for (const socket of pending.values()) {
        socket.emit('room:ended', {
          sessionId,
          status,
          ...(endedBy ? { endedBy, endReason } : {}),
        });
        this.scheduleDisconnect(socket);
      }
      this.lobbySockets.delete(sessionId);
    }
    const pendingSpectators = this.lobbySpectators.get(sessionId);
    if (pendingSpectators) {
      for (const socket of pendingSpectators.values()) {
        socket.emit('room:ended', {
          sessionId,
          status,
          ...(endedBy ? { endedBy, endReason } : {}),
        });
        this.scheduleDisconnect(socket);
      }
      this.lobbySpectators.delete(sessionId);
      this.lobbySpectatorViews.delete(sessionId);
    }
  }

  /** Best-effort shutdown: tell live sockets the process is ending. */
  closeAll(status: 'CANCELLED' | 'FINISHED' = 'CANCELLED'): void {
    for (const sessionId of new Set([
      ...this.rooms.keys(),
      ...this.lobbySockets.keys(),
      ...this.lobbySpectators.keys(),
      ...this.initializations.keys(),
    ])) {
      this.closeRoom(sessionId, status);
    }
  }

  async answer(
    sessionId: string,
    actorId: string,
    input: { questionId: string; choice: EngineChoice; requestId: string },
    socket: RoomSocket,
  ): Promise<AnswerAck | ScoreRaceAck> {
    if (this.socketOwner.get(socket)?.role === 'SPECTATOR') {
      throw new EngineError(403, 'FORBIDDEN', 'Spectators cannot answer questions.');
    }
    let room: ActiveRoom | null | undefined = this.rooms.get(sessionId);
    if (!room) room = await this.ensureRoom(sessionId);
    if (!room) {
      throw new EngineError(409, 'ROOM_NOT_RUNNING', 'This room is not running.');
    }
    const now = this.now();
    this.pruneRevoked(now);
    if (this.isRevoked(sessionId, actorId)) {
      throw new EngineError(403, 'NOT_ATTACHED', 'This credential was revoked.');
    }
    if (room.terminalAt !== null && now - room.terminalAt >= this.retryWindowMs) {
      throw new EngineError(409, 'ROOM_NOT_RUNNING', 'This room is not running.');
    }
    if (room.sockets.get(actorId) !== socket) {
      throw new EngineError(403, 'NOT_ATTACHED', 'Attach to the room before answering.');
    }
    const cached = room.engine.receiptFor(actorId, input.questionId, input.requestId);
    if (cached) return cached;
    if (room.terminalStatus !== null || room.finalized) {
      throw new EngineError(409, 'NOT_ACCEPTING_ANSWERS', 'The room is not accepting answers.');
    }
    return this.enqueue(room, async () => {
      // Re-check the current socket: a queued command from a replaced/removed
      // socket must not inherit the new socket's authority.
      if (room.sockets.get(actorId) !== socket) {
        throw new EngineError(403, 'NOT_ATTACHED', 'Attach to the room before answering.');
      }
      // Processing time is authoritative: a command queued behind other work may
      // have crossed a question/match deadline while it waited.
      const receivedAt = this.now();
      await this.processRoom(room, receivedAt);
      const queuedReceipt = room.engine.receiptFor(
        actorId,
        input.questionId,
        input.requestId,
      );
      if (queuedReceipt) return queuedReceipt;
      if (room.terminalStatus !== null || room.finalized) {
        throw new EngineError(409, 'NOT_ACCEPTING_ANSWERS', 'The room is not accepting answers.');
      }
      const ack = room.engine.answer({
        actorId,
        questionId: input.questionId,
        choice: input.choice,
        requestId: input.requestId,
        receivedAt,
      });
      if (room.engine.mode === 'PVP_SCORE_RACE') {
        const currentSocket = room.sockets.get(actorId);
        if (currentSocket) this.emitState(currentSocket, actorId, room, receivedAt);
        this.scheduleStandings(room);
      } else {
        this.broadcastPlayerProgress(room, receivedAt);
        // Speed, Streak and HP share a round. Reveal immediately once every
        // non-eliminated player has answered; do not make a full room wait out
        // a timer whose only remaining job was to collect missing answers.
        for (const event of room.engine.revealWhenAllEligibleAnswered(receivedAt)) {
          await this.publishEvent(room, event, receivedAt);
        }
      }
      return ack;
    });
  }

  stateFor(
    sessionId: string,
    actorId: string,
    socket?: RoomSocket,
  ): EnginePublicState | ScoreRaceState | RoomWatchState | CancelledRoomState | null {
    const room = this.rooms.get(sessionId);
    if (!room) return null;
    const now = this.now();
    this.pruneRevoked(now);
    if (this.isRevoked(sessionId, actorId)) {
      throw new EngineError(403, 'NOT_ATTACHED', 'This credential was revoked.');
    }
    if (socket && room.sockets.get(actorId) !== socket) {
      if (room.spectators.get(actorId) === socket) {
        return this.spectatorEngineState(room, now, actorId) as RoomWatchState;
      }
      throw new EngineError(403, 'NOT_ATTACHED', 'This socket is no longer attached.');
    }
    if (room.terminalAt !== null && now - room.terminalAt >= (room.terminalStatus === 'FINISHED' ? POSTMATCH_RETENTION_MS : this.retryWindowMs)) {
      this.cleanupRetiredRoom(sessionId, room, now);
      return null;
    }
    return this.stateForInternal(room, actorId, now);
  }

  private stateForInternal(
    room: ActiveRoom,
    actorId: string,
    now: number,
  ): EnginePublicState | ScoreRaceState | CancelledRoomState {
    if (room.terminalStatus === 'CANCELLED') {
      const base = room.engine.stateFor(actorId, now);
      return {
        sessionId: room.sessionId,
        mode: room.engine.mode,
        rulesVersion: room.engine.rulesVersion,
        status: 'CANCELLED',
        phase: 'CANCELLED',
        stateVersion: base.stateVersion,
        serverNow: now,
        question: null,
        standings: null,
        roundResult: null,
        endedBy: room.endedBy ?? 'HOST',
        endReason: room.endReason ?? null,
        you: { actorId: base.you.actorId, nickname: base.you.nickname },
      };
    }
    return this.playerState(room, actorId, now);
  }

  /** Attach safe room-wide progress and presence to player snapshots. */
  private playerState(room: ActiveRoom, actorId: string, now: number): EnginePublicState | ScoreRaceState | CancelledRoomState {
    const state = room.engine.stateFor(actorId, now);
    const rows = room.engine.standings();
    const players = rows.map((row) => {
      const disconnectCount = room.disconnectCounts.get(row.actorId) ?? 0;
      const forfeited = Boolean(row.forfeitReason) || disconnectCount >= 3;
      return {
        actorId: row.actorId,
        nickname: row.nickname,
        isHost: row.actorId === room.hostActorId,
        eliminated: row.eliminated,
        forfeited,
        forfeitReason: row.forfeitReason ?? null,
        answered: row.answered,
        connected: room.sockets.has(row.actorId) || (forfeited && room.spectators.has(row.actorId)),
      };
    });
    const eligibleCount = rows.filter((row) => !row.eliminated).length;
    return {
      ...state,
      hostActorId: room.hostActorId,
      you: {
        ...state.you,
        isHost: actorId === room.hostActorId,
        role: 'PLAYER' as const,
      },
      players,
      ...(room.engine.mode === 'PVP_SCORE_RACE' ? {} : { answeredCount: players.filter((player) => player.answered && !player.eliminated).length }),
      totalAnswerers: eligibleCount,
    } as unknown as EnginePublicState | ScoreRaceState;
  }

  private broadcastPlayerProgress(room: ActiveRoom, now: number): void {
    for (const [actorId, socket] of room.sockets) this.emitState(socket, actorId, room, now);
  }

  async sweepOnce(): Promise<void> {
    for (const room of this.rooms.values()) {
      if (room.terminalStatus === 'FINISHED' && room.hostAbsentSince !== null && !room.hostTransferAttempted &&
          this.now() - room.hostAbsentSince >= HOST_GRACE_MS && this.now() >= (room.postmatchRetryAt ?? 0)) this.queuePostmatch(room);
      // Read the clock inside the queued callback; a backlog must not make a
      // sweep apply an old timestamp after a deadline has passed.
      void this.enqueue(room, () => this.processRoom(room, this.now())).catch(() => undefined);
    }
    for (const [sessionId, room] of this.recoveredPostmatches) {
      const now = this.now();
      if (now - room.terminalAt >= POSTMATCH_RETENTION_MS) {
        this.recoveredPostmatches.delete(sessionId);
        for (const socket of room.sockets.values()) {
          socket.emit('room:closed', { sessionId, status: 'FINISHED' });
          socket.disconnect(true);
        }
        for (const socket of room.spectators.values()) {
          socket.emit('room:closed', { sessionId, status: 'FINISHED' });
          socket.disconnect(true);
        }
      } else if (room.hostAbsentSince !== null && !room.hostTransferAttempted &&
                 now - room.hostAbsentSince >= HOST_GRACE_MS && now >= (room.postmatchRetryAt ?? 0)) this.queuePostmatch(room);
    }
    // Receipt/terminal/revocation retention is deliberately bounded.
    const now = this.now();
    this.pruneLobbyHostLosses(now);
    this.cleanupRetired(now);
    this.pruneRevoked(now);
  }

  isPostmatchSocket(sessionId: string, actorId: string, socket: RoomSocket): boolean {
    const room = this.rooms.get(sessionId) ?? this.recoveredPostmatches.get(sessionId);
    return !!room && room.terminalStatus === 'FINISHED' && room.terminalAt !== null &&
      this.now() - room.terminalAt < POSTMATCH_RETENTION_MS && room.sockets.get(actorId) === socket &&
      !this.isRevoked(sessionId, actorId);
  }

  isReadOnlyWatcherSocket(sessionId: string, actorId: string, socket: RoomSocket): boolean {
    const owner = this.socketOwner.get(socket);
    if (!owner || owner.sessionId !== sessionId || owner.actorId !== actorId || owner.role !== 'SPECTATOR') return false;
    return this.rooms.get(sessionId)?.spectators.get(actorId) === socket ||
      this.recoveredPostmatches.get(sessionId)?.spectators.get(actorId) === socket ||
      this.lobbySpectators.get(sessionId)?.get(actorId) === socket;
  }

  readOnlyStateFor(sessionId: string, actorId: string, socket: RoomSocket,
    view: Awaited<ReturnType<typeof getRoomState>>): unknown {
    if (!this.isReadOnlyWatcherSocket(sessionId, actorId, socket)) {
      throw new EngineError(403, 'NOT_ATTACHED', 'This socket is no longer attached.');
    }
    const room = this.rooms.get(sessionId);
    if (room?.spectators.get(actorId) === socket) return this.watchState(room, view, this.now());
    return this.watchStateFromView(view, this.now());
  }

  /** Announce a successor without exposing credentials. */
  handleRematch(sessionId: string, next: RoomStateView): void {
    const room = this.rooms.get(sessionId) ?? this.recoveredPostmatches.get(sessionId);
    if (!room || room.terminalStatus !== 'FINISHED') return;
    for (const socket of room.sockets.values()) {
      socket.emit('room:rematch', { sessionId, nextSessionId: next.sessionId, roomCode: next.roomCode });
    }
    for (const socket of room.spectators.values()) {
      socket.emit('room:rematch', { sessionId, nextSessionId: next.sessionId, roomCode: next.roomCode });
    }
  }

  private queuePostmatch(room: PostmatchPresence): void {
    if (room.postmatchChecking) { room.postmatchDirty = true; return; }
    room.postmatchChecking = true;
    void this.enqueue(room, async () => {
      try {
        if (this.rooms.get(room.sessionId) !== room && this.recoveredPostmatches.get(room.sessionId) !== room) return;
        if (room.terminalStatus !== 'FINISHED') return;
        const session = await this.prisma.gameSession.findUnique({
          where: { id: room.sessionId },
          include: { results: true },
        });
        if (!session || session.status !== 'FINISHED') return;
        let hostActorId = session.hostActorId;
        const now = this.now();
        const playerIds = new Set(session.results.filter((result) => result.role === 'PLAYER').map((result) => result.actorId));
        const connectedPlayerIds = new Set([...room.sockets.keys(), ...[...room.spectators.keys()].filter((id) => playerIds.has(id))]);
        if (connectedPlayerIds.has(hostActorId)) room.hostAbsentSince = null;
        else if (room.hostAbsentSince === null) room.hostAbsentSince = now;
        if (room.hostAbsentSince !== null && now - room.hostAbsentSince >= HOST_GRACE_MS) {
          room.hostTransferAttempted = true;
          const elected = connectedPlayerIds.size ? await transferFinishedHost(this.prisma, room.sessionId, connectedPlayerIds, now) : null;
          if (elected) {
            const previousHostActorId = hostActorId;
            hostActorId = elected;
            if ('engine' in room) room.hostActorId = elected;
            room.hostAbsentSince = connectedPlayerIds.has(elected) ? null : now;
            const transferPayload = {
              sessionId: room.sessionId,
              previousHostActorId,
              hostActorId: elected,
              hostNickname: session.results.find((p) => p.actorId === elected)?.nickname ?? null,
              serverNow: now,
            };
            for (const socket of room.sockets.values()) socket.emit('room:host:transferred', transferPayload);
            for (const socket of room.spectators.values()) socket.emit('room:host:transferred', transferPayload);
          }
        }
        const connectedActorIds = [...connectedPlayerIds];
        const settings = session.settings && typeof session.settings === 'object' && !Array.isArray(session.settings) ? session.settings as Record<string, unknown> : {};
        const payload = { sessionId: room.sessionId, status: 'FINISHED', hostActorId, connectedActorIds,
          hostGraceEndsAt: room.hostAbsentSince === null ? null : new Date(room.hostAbsentSince + HOST_GRACE_MS).toISOString(),
          expiresAt: new Date(room.terminalAt! + POSTMATCH_RETENTION_MS).toISOString(),
          nextSessionId: typeof settings.nextSessionId === 'string' ? settings.nextSessionId : null,
          players: session.results.map((p) => ({ actorId: p.actorId, nickname: p.nickname,
            isHost: p.actorId === hostActorId, connected: connectedPlayerIds.has(p.actorId), status: p.status })), serverNow: now };
        for (const socket of room.sockets.values()) socket.emit('room:postmatch', payload);
        for (const socket of room.spectators.values()) socket.emit('room:postmatch', payload);
      } catch (err) {
        room.hostTransferAttempted = false;
        room.postmatchRetryAt = this.now() + 1_000;
        this.onFinalizeError?.(err);
      }
      finally {
        room.postmatchChecking = false;
        if (room.postmatchDirty) { room.postmatchDirty = false; room.hostTransferAttempted = false; this.queuePostmatch(room); }
      }
    });
  }

  private actorKey(sessionId: string, actorId: string): string {
    return `${sessionId}:${actorId}`;
  }

  private isRevoked(sessionId: string, actorId: string): boolean {
    return this.revokedActors.has(this.actorKey(sessionId, actorId));
  }

  private pruneRevoked(now: number): void {
    for (const [key, at] of this.revokedActors) {
      if (now - at >= this.retryWindowMs) this.revokedActors.delete(key);
    }
  }

  private cleanupRetired(now: number): void {
    for (const [sessionId, room] of this.rooms) {
      this.cleanupRetiredRoom(sessionId, room, now);
    }
  }

  private cleanupRetiredRoom(sessionId: string, room: ActiveRoom, now: number): void {
    if (room.terminalAt === null || now - room.terminalAt < this.retryWindowMs) return;
    if (this.rooms.get(sessionId) !== room) return;
    if (room.terminalStatus === 'FINISHED' && now - room.terminalAt < POSTMATCH_RETENTION_MS) {
      this.cancelStandings(room);
      const watchTimer = this.watchTimers.get(room);
      if (watchTimer) { clearTimeout(watchTimer); this.watchTimers.delete(room); }
      const recovered: RecoveredPostmatch = {
        sessionId, terminalStatus: 'FINISHED', terminalAt: room.terminalAt,
        sockets: room.sockets, spectators: room.spectators, queue: Promise.resolve(), hostAbsentSince: room.hostAbsentSince,
        postmatchChecking: false, postmatchDirty: false,
        hostTransferAttempted: room.hostTransferAttempted, postmatchRetryAt: room.postmatchRetryAt,
      };
      this.recoveredPostmatches.set(sessionId, recovered);
      this.rooms.delete(sessionId);
      this.queuePostmatch(recovered);
      return;
    }
    this.cancelStandings(room);
    const status = room.terminalStatus ?? 'CANCELLED';
    for (const socket of room.sockets.values()) {
      socket.emit('room:closed', { sessionId, status });
      socket.disconnect(true);
    }
    for (const socket of room.spectators.values()) {
      socket.emit('room:closed', { sessionId, status });
      socket.disconnect(true);
    }
    for (const key of this.revokedActors.keys()) {
      if (key.startsWith(`${sessionId}:`)) this.revokedActors.delete(key);
    }
    this.rooms.delete(sessionId);
  }

  private async processRoom(room: ActiveRoom, now: number): Promise<void> {
    if (room.finalized || room.terminalStatus !== null) return;
    // A failed finalization is retried even though the engine is already FINISHED.
    if (room.engine.phase === 'FINISHED') {
      await this.finalizeRoom(room, now);
      return;
    }
    const events = room.engine.sweep(now);
    for (const event of events) {
      await this.publishEvent(room, event, now);
    }
  }

  private async publishEvent(room: ActiveRoom, event: EngineEvent, now: number): Promise<void> {
    this.broadcastWatch(room, now);
    if (event.type === 'QUESTION_OPENED') {
      const eventName = room.engine.mode === 'PVP_SCORE_RACE' ? 'question:advanced' : 'round:opened';
      if (event.actorId) {
        if (room.engine.mode === 'PVP_SCORE_RACE') this.scheduleStandings(room);
        const socket = room.sockets.get(event.actorId);
        if (socket) {
          try {
            const state = this.playerState(room, event.actorId, now);
            socket.emit('room:state', state);
            socket.emit(eventName, state);
          } catch {
            // Removed players are handled by disconnectActor.
          }
        }
      } else {
        this.broadcastState(room, now, eventName);
      }
      return;
    }
    if (event.type === 'REVEAL') {
      this.broadcastState(room, now, 'round:reveal');
      this.broadcastStandings(room, now);
      return;
    }
    if (event.type === 'FINISHED') {
      this.flushStandings(room);
      this.broadcastState(room, now, 'room:state');
      room.finalizing = true;
      await this.finalizeRoom(room, now);
    }
  }

  private async finalizeRoom(room: ActiveRoom, now: number): Promise<void> {
    if (room.finalized) return;
    room.finalizing = true;
    try {
      await this.prisma.gameSession.updateMany({
        where: { id: room.sessionId, status: 'RUNNING' },
        data: { status: 'FINALIZING' },
      });
      const finishedAt = new Date(now);
      await this.finalizer.finalize({
        sessionId: room.sessionId,
        standings: room.engine.finalScores(),
        finishedAt,
        credentialExpiresAt: new Date(now + this.credentialTtlMs),
      });
      room.finalized = true;
      room.finalizing = false;
      const session = await this.prisma.gameSession.findUnique({
        where: { id: room.sessionId },
        select: { status: true, hostActorId: true },
      });
      if (session?.hostActorId) room.hostActorId = session.hostActorId;
      const status = session?.status === 'CANCELLED' ? 'CANCELLED' : 'FINISHED';
      const alreadyTerminal = room.terminalAt !== null;
      if (room.terminalStatus === null) room.terminalStatus = status;
      if (room.terminalAt === null) room.terminalAt = now;
      const watchTimer = this.watchTimers.get(room);
      if (watchTimer) { clearTimeout(watchTimer); this.watchTimers.delete(room); }
      if (!alreadyTerminal) {
        for (const [actorId, socket] of room.sockets) {
          try {
            const state = this.stateForInternal(room, actorId, now);
            socket.emit('room:ended', {
              sessionId: room.sessionId,
              status,
              ...(status === 'FINISHED' ? { standings: room.engine.standings() } : {}),
              finishedAt: finishedAt.toISOString(),
              serverNow: now,
              state,
            });
            socket.emit('room:state', state);
          } catch {
            // Removed actors are disconnected separately.
          }
        }
        for (const [actorId, socket] of room.spectators) {
          const state = this.spectatorEngineState(room, now, actorId);
          socket.emit('room:ended', { sessionId: room.sessionId, status, finishedAt: finishedAt.toISOString(), serverNow: now, state });
          socket.emit('room:state', state);
        }
      }
      if (status === 'FINISHED') this.queuePostmatch(room);
      // Retain terminal state for post-match presence; receipts expire independently.
    } catch (err) {
      room.finalizing = false;
      this.onFinalizeError?.(err);
      // Keep the room in memory; the next sweep retries finalization.
    }
  }

  private broadcastStandings(room: ActiveRoom, now: number): void {
    const standings = room.engine.standings();
    for (const socket of room.sockets.values()) {
      socket.emit('standings:updated', { sessionId: room.sessionId, standings, serverNow: now });
    }
    this.broadcastWatch(room, now);
  }

  private broadcastWatch(room: ActiveRoom, now: number): void {
    if (!room.spectators.size) return;
    if (this.watchTimers.has(room)) return;
    const timer = setTimeout(() => {
      this.watchTimers.delete(room);
      const tickNow = this.now();
      const base = this.spectatorEngineState(room, tickNow) as Record<string, unknown> & {
        standings?: Array<{ actorId: string; nickname: string; score: number; eliminated: boolean; forfeitReason?: string | null }>;
      };
      const signature = JSON.stringify({ ...base, serverNow: undefined, you: undefined });
      if (signature === this.watchStateSignatures.get(room)) return;
      this.watchStateSignatures.set(room, signature);
      const standingsByActor = new Map((base.standings ?? []).map((entry) => [entry.actorId, entry]));
      for (const [actorId, socket] of room.spectators) {
        const playerEntry = standingsByActor.get(actorId);
        const you = playerEntry
          ? {
              actorId: playerEntry.actorId,
              nickname: playerEntry.nickname,
              isHost: playerEntry.actorId === room.hostActorId,
              role: 'PLAYER' as const,
              score: playerEntry.score,
              eliminated: playerEntry.eliminated,
              forfeited: Boolean(playerEntry.forfeitReason) || (room.disconnectCounts.get(playerEntry.actorId) ?? 0) >= 3,
              forfeitReason: playerEntry.forfeitReason ?? null,
            }
          : { actorId, nickname: '', isHost: false, role: 'SPECTATOR' as const };
        socket.emit('room:state', { ...base, you });
      }
    }, 500);
    timer.unref();
    this.watchTimers.set(room, timer);
  }

  private spectatorEngineState(room: ActiveRoom, now: number, actorId?: string): unknown {
    const engineState = room.engine.watchState(now);
    const standings = engineState.standings;
    const playerEntry = actorId ? standings.find((p) => p.actorId === actorId) : undefined;
    const isFinished = room.terminalStatus === 'FINISHED';
    const isCancelled = room.terminalStatus === 'CANCELLED';
    const you = !actorId
      ? null
      : playerEntry
        ? {
            actorId: playerEntry.actorId,
            nickname: playerEntry.nickname,
            isHost: playerEntry.actorId === room.hostActorId,
            role: 'PLAYER' as const,
            score: playerEntry.score,
            eliminated: playerEntry.eliminated,
            forfeited: Boolean(playerEntry.forfeitReason) || (room.disconnectCounts.get(playerEntry.actorId) ?? 0) >= 3,
            forfeitReason: playerEntry.forfeitReason ?? null,
          }
        : {
            actorId,
            nickname: '',
            isHost: isFinished ? actorId === room.hostActorId : false,
            role: 'SPECTATOR' as const,
          };
    return {
      ...engineState,
      readOnly: true,
      hostActorId: room.hostActorId,
      ...(room.terminalStatus ? { status: room.terminalStatus, phase: room.terminalStatus } : {}),
      ...(isCancelled ? { endedBy: room.endedBy ?? 'HOST', endReason: room.endReason ?? null } : {}),
      you,
      players: standings.map((p) => {
        const disconnectCount = room.disconnectCounts.get(p.actorId) ?? 0;
        const forfeited = Boolean(p.forfeitReason) || disconnectCount >= 3;
        return {
          actorId: p.actorId,
          nickname: p.nickname,
          isHost: p.actorId === room.hostActorId,
          score: p.score,
          eliminated: p.eliminated,
          status: 'ACTIVE',
          role: 'PLAYER',
          disconnectCount,
          connected: room.sockets.has(p.actorId) || (forfeited && room.spectators.has(p.actorId)),
          forfeited,
          forfeitReason: p.forfeitReason ?? null,
        };
      }),
    };
  }

  private scheduleStandings(room: ActiveRoom): void {
    if (this.standingsTimers.has(room)) return;
    const timer = setTimeout(() => {
      // The queued callback sees all answers processed before it, and cannot
      // publish after a synchronous close has cancelled the pending update.
      void this.enqueue(room, async () => {
        if (this.standingsTimers.get(room) !== timer) return;
        this.flushStandings(room);
      }).catch(() => undefined);
    }, 100);
    timer.unref();
    this.standingsTimers.set(room, timer);
  }

  private cancelStandings(room: ActiveRoom): boolean {
    const timer = this.standingsTimers.get(room);
    if (!timer) return false;
    clearTimeout(timer);
    this.standingsTimers.delete(room);
    return true;
  }

  private flushStandings(room: ActiveRoom): void {
    if (this.cancelStandings(room)) this.broadcastStandings(room, this.now());
  }

  private broadcastState(
    room: ActiveRoom,
    now: number,
    eventName: 'round:opened' | 'round:reveal' | 'question:advanced' | 'room:state',
  ): void {
    for (const [actorId, socket] of room.sockets) {
      try {
        const state = this.playerState(room, actorId, now);
        socket.emit('room:state', state);
        if (eventName !== 'room:state') socket.emit(eventName, state);
      } catch {
        // Removed players are handled by disconnectActor.
      }
    }
  }

  private emitState(socket: RoomSocket, actorId: string, room: ActiveRoom, now: number): void {
    try {
      socket.emit('room:state', this.playerState(room, actorId, now));
    } catch {
      // Ignore removed players.
    }
  }

  private replaceSocket(sessionId: string, actorId: string, socket: RoomSocket, role: 'PLAYER' | 'SPECTATOR' = 'PLAYER'): void {
    const room = this.rooms.get(sessionId);
    const recovered = this.recoveredPostmatches.get(sessionId);
    const existing = role === 'SPECTATOR'
      ? room?.spectators.get(actorId) ?? recovered?.spectators.get(actorId) ?? this.lobbySpectators.get(sessionId)?.get(actorId)
      : room?.sockets.get(actorId) ?? recovered?.sockets.get(actorId) ?? this.lobbySockets.get(sessionId)?.get(actorId);
    if (existing && existing !== socket) {
      this.socketOwner.delete(existing);
      existing.disconnect(true);
    }
  }

  private failSocket(socket: RoomSocket, err: unknown): void {
    const code = err instanceof EngineError ? err.code : 'ROOM_ATTACH_FAILED';
    const message = err instanceof EngineError ? err.message : 'Could not attach to the room.';
    socket.emit('room:error', { code, message });
    this.scheduleDisconnect(socket);
  }

  private scheduleDisconnect(socket: RoomSocket): void {
    const timer = setTimeout(() => socket.disconnect(true), 250);
    timer.unref();
  }

  private enqueue<T>(room: { queue: Promise<void> }, task: () => Promise<T> | T): Promise<T> {
    const next = room.queue.then(task, task);
    room.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

export function createRoomFinalizer(prisma: PrismaClient): RoomFinalizer {
  return {
    async finalize(payload: RoomFinalizePayload): Promise<void> {
      await prisma.$transaction(async (tx) => {
        // Serialize finalization with host leave/end, which lock this same row
        // before changing the session and participant results.
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "game_sessions" WHERE "id" = ${payload.sessionId} FOR UPDATE
        `;
        if (locked.length === 0) return;
        const session = await tx.gameSession.findUnique({ where: { id: payload.sessionId } });
        if (!session) return;
        if (session.status === 'CANCELLED' || session.status === 'FINISHED') return;
        await tx.gameSession.updateMany({
          where: { id: payload.sessionId, status: { in: ['RUNNING', 'FINALIZING'] } },
          data: {
            status: 'FINISHED',
            finishedAt: payload.finishedAt,
            credentialExpiresAt: payload.credentialExpiresAt,
          },
        });
        await tx.gameResult.updateMany({
          where: { sessionId: payload.sessionId, role: 'SPECTATOR', status: 'ACTIVE' },
          data: { status: 'FINALIZED', finishedAt: payload.finishedAt,
            credentialExpiresAt: payload.credentialExpiresAt },
        });
        // The previous per-player updates finalized the first occurrence of an
        // actor and ignored any later duplicates once its status changed.
        const standings = [...new Map(
          [...payload.standings].reverse().map((standing) => [standing.actorId, standing]),
        ).values()];
        if (standings.length === 0) return;
        const { Prisma } = await import('@prisma/client');
        const values = standings.map((standing) => Prisma.sql`(
          ${standing.actorId}::text, ${standing.score}::integer,
          ${standing.eliminated}::boolean, ${standing.maxStreak ?? 0}::integer,
          ${standing.finalHp ?? null}::integer, ${standing.eliminationReason ?? null}::text
        )`);
        await tx.$executeRaw`
          UPDATE "game_results" AS result
          SET "status" = 'FINALIZED', "score" = standing.score,
              "eliminated" = standing.eliminated, "maxStreak" = standing.max_streak,
              "finalHp" = standing.final_hp, "eliminationReason" = standing.elimination_reason,
              "finishedAt" = ${payload.finishedAt}, "credentialExpiresAt" = ${payload.credentialExpiresAt}
          FROM (VALUES ${Prisma.join(values)}) AS standing
            (actor_id, score, eliminated, max_streak, final_hp, elimination_reason)
          WHERE result."sessionId" = ${payload.sessionId}
            AND result."actorId" = standing.actor_id AND result."status" = 'ACTIVE' AND result."role" = 'PLAYER'
        `;
      });
    },
  };
}
