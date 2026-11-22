import type { Prisma, PrismaClient } from '@prisma/client';
import { getRoomState, readRoomSettings, type RoomStateView } from './service';
import { cancelSoleDisconnectedLobby, transferFinishedHost } from './postmatch';
import {
  EngineError,
  SpeedEngine,
  type EngineChoice,
  type EngineEvent,
  type EngineItem,
  type EnginePublicState,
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
  engine: SpeedEngine | ScoreRaceEngine;
  sockets: Map<string, RoomSocket>;
  queue: Promise<void>;
  finalizing: boolean;
  finalized: boolean;
  terminalStatus: 'CANCELLED' | 'FINISHED' | null;
  terminalAt: number | null;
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
  you: { actorId: string; nickname: string };
}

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
  private readonly socketOwner = new WeakMap<RoomSocket, { sessionId: string; actorId: string }>();
  private readonly standingsTimers = new Map<ActiveRoom, NodeJS.Timeout>();
  private timer: NodeJS.Timeout | null = null;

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
    this.timer = setInterval(() => {
      void this.sweepOnce();
    }, this.sweepIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const room of this.standingsTimers.keys()) this.flushStandings(room);
  }

  hasRoom(sessionId: string): boolean {
    return this.rooms.has(sessionId);
  }

  /** Load a RUNNING room into memory. Concurrent callers share one load. */
  async ensureRoom(sessionId: string): Promise<ActiveRoom | null> {
    const existing = this.rooms.get(sessionId);
    if (existing) return existing;

    const pending = this.initializations.get(sessionId);
    if (pending) return pending;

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

  private async loadRoom(sessionId: string): Promise<ActiveRoom | null> {
    const session = await this.prisma.gameSession.findUnique({
      where: { id: sessionId },
      include: { results: true },
    });
    if (!session || session.kind !== 'ROOM' || session.status !== 'RUNNING') return null;
    const players = session.results
      .filter((result) => result.status === 'ACTIVE')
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
      engine,
      sockets: new Map(),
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
    if (this.isRevoked(sessionId, actorId)) {
      this.failSocket(socket, new EngineError(403, 'NOT_ATTACHED', 'This credential was revoked.'));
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
      this.socketOwner.set(socket, { sessionId, actorId });
      socket.emit('room:attached', { sessionId, roomCode: view.roomCode, state: view });
      return;
    }

    this.replaceSocket(sessionId, actorId, socket);
    let room: ActiveRoom | null | undefined = this.rooms.get(sessionId);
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

    // Reauthorize after initialization: host leave/unpublish/end may have raced
    // the room load and changed membership or lifecycle while it was suspended.
    let currentView: Awaited<ReturnType<typeof getRoomState>>;
    try {
      currentView = await getRoomState(this.prisma, sessionId, tokenHash);
    } catch (err) {
      this.lobbySockets.get(sessionId)?.delete(actorId);
      this.failSocket(socket, err);
      return;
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
    socket.emit('room:attached', {
      sessionId,
      roomCode: room.roomCode,
      state: room.engine.stateFor(actorId, this.now()),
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
      you: { actorId: view.you.actorId, nickname: view.you.nickname },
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
        sockets: new Map(), queue: Promise.resolve(), hostAbsentSince: null,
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
    if (room?.sockets.get(owner.actorId) === socket) {
      room.sockets.delete(owner.actorId);
      if (room.terminalStatus === 'FINISHED') { room.hostTransferAttempted = false; this.queuePostmatch(room); }
    }
    const pending = this.lobbySockets.get(owner.sessionId);
    if (pending?.get(owner.actorId) === socket) {
      pending.delete(owner.actorId);
      // Replacements and running-room initialization are not lobby departures.
      if (!room && !this.initializations.has(owner.sessionId)) {
        void Promise.resolve().then(async () => {
          if (this.lobbySockets.get(owner.sessionId)?.has(owner.actorId)) return;
          if (await cancelSoleDisconnectedLobby(this.prisma, owner.sessionId, owner.actorId, this.now())) {
            this.closeRoom(owner.sessionId, 'CANCELLED');
          }
        }).catch((err) => this.onFinalizeError?.(err));
      }
    }
    this.socketOwner.delete(socket);
  }

  /** Revoke runtime/socket/receipt authority immediately (leave/kick). */
  disconnectActor(sessionId: string, actorId: string): void {
    this.revokedActors.set(this.actorKey(sessionId, actorId), this.now());
    const room = this.rooms.get(sessionId);
    if (room) {
      const socket = room.sockets.get(actorId);
      room.sockets.delete(actorId);
      if (room.terminalStatus !== 'FINISHED') room.engine.removePlayer(actorId);
      if (room.terminalStatus === 'FINISHED') { room.hostTransferAttempted = false; this.queuePostmatch(room); }
      if (socket) {
        socket.emit('room:error', { code: 'REMOVED_FROM_ROOM', message: 'You were removed from the room.' });
        socket.disconnect(true);
      }
    }
    const recovered = this.recoveredPostmatches.get(sessionId);
    const recoveredSocket = recovered?.sockets.get(actorId);
    if (recovered && recoveredSocket) {
      recovered.sockets.delete(actorId);
      recovered.hostTransferAttempted = false;
      this.queuePostmatch(recovered);
      recoveredSocket.emit('room:error', { code: 'REMOVED_FROM_ROOM', message: 'You were removed from the room.' });
      recoveredSocket.disconnect(true);
    }
    const pending = this.lobbySockets.get(sessionId);
    const pendingSocket = pending?.get(actorId);
    if (pendingSocket) {
      pending?.delete(actorId);
      pendingSocket.emit('room:error', { code: 'REMOVED_FROM_ROOM', message: 'You were removed from the room.' });
      pendingSocket.disconnect(true);
    }
  }

  leavePostmatchActor(sessionId: string, actorId: string): void {
    this.disconnectActor(sessionId, actorId);
  }

  /** Close a room after HTTP cancellation/end. */
  closeRoom(sessionId: string, status: 'CANCELLED' | 'FINISHED' = 'CANCELLED'): void {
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
      const now = this.now();
      for (const [actorId, socket] of room.sockets) {
        try {
          const state = this.stateForInternal(room, actorId, now);
          socket.emit('room:ended', { sessionId, status, state, serverNow: now });
          socket.emit('room:state', state);
        } catch {
          // Removed actors are disconnected separately.
        }
      }
      if (status === 'FINISHED') this.queuePostmatch(room);
    }
    const pending = this.lobbySockets.get(sessionId);
    if (pending) {
      for (const socket of pending.values()) {
        socket.emit('room:ended', { sessionId, status });
        this.scheduleDisconnect(socket);
      }
      this.lobbySockets.delete(sessionId);
    }
  }

  /** Best-effort shutdown: tell live sockets the process is ending. */
  closeAll(status: 'CANCELLED' | 'FINISHED' = 'CANCELLED'): void {
    for (const sessionId of new Set([
      ...this.rooms.keys(),
      ...this.lobbySockets.keys(),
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
      }
      return ack;
    });
  }

  stateFor(
    sessionId: string,
    actorId: string,
    socket?: RoomSocket,
  ): EnginePublicState | ScoreRaceState | CancelledRoomState | null {
    const room = this.rooms.get(sessionId);
    if (!room) return null;
    const now = this.now();
    this.pruneRevoked(now);
    if (this.isRevoked(sessionId, actorId)) {
      throw new EngineError(403, 'NOT_ATTACHED', 'This credential was revoked.');
    }
    if (socket && room.sockets.get(actorId) !== socket) {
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
        you: { actorId: base.you.actorId, nickname: base.you.nickname },
      };
    }
    return room.engine.stateFor(actorId, now);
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
      } else if (room.hostAbsentSince !== null && !room.hostTransferAttempted &&
                 now - room.hostAbsentSince >= HOST_GRACE_MS && now >= (room.postmatchRetryAt ?? 0)) this.queuePostmatch(room);
    }
    // Receipt/terminal/revocation retention is deliberately bounded.
    const now = this.now();
    this.cleanupRetired(now);
    this.pruneRevoked(now);
  }

  isPostmatchSocket(sessionId: string, actorId: string, socket: RoomSocket): boolean {
    const room = this.rooms.get(sessionId) ?? this.recoveredPostmatches.get(sessionId);
    return !!room && room.terminalStatus === 'FINISHED' && room.terminalAt !== null &&
      this.now() - room.terminalAt < POSTMATCH_RETENTION_MS && room.sockets.get(actorId) === socket &&
      !this.isRevoked(sessionId, actorId);
  }

  /** Announce a successor without exposing credentials. */
  handleRematch(sessionId: string, next: RoomStateView): void {
    const room = this.rooms.get(sessionId) ?? this.recoveredPostmatches.get(sessionId);
    if (!room || room.terminalStatus !== 'FINISHED') return;
    for (const socket of room.sockets.values()) {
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
        if (room.sockets.has(hostActorId)) room.hostAbsentSince = null;
        else if (room.hostAbsentSince === null) room.hostAbsentSince = now;
        if (room.hostAbsentSince !== null && now - room.hostAbsentSince >= HOST_GRACE_MS) {
          room.hostTransferAttempted = true;
          const elected = room.sockets.size ? await transferFinishedHost(this.prisma, room.sessionId, new Set(room.sockets.keys()), now) : null;
          if (elected) {
            hostActorId = elected;
            room.hostAbsentSince = room.sockets.has(elected) ? null : now;
          }
        }
        const connectedActorIds = [...room.sockets.keys()];
        const settings = session.settings && typeof session.settings === 'object' && !Array.isArray(session.settings) ? session.settings as Record<string, unknown> : {};
        const payload = { sessionId: room.sessionId, status: 'FINISHED', hostActorId, connectedActorIds,
          hostGraceEndsAt: room.hostAbsentSince === null ? null : new Date(room.hostAbsentSince + HOST_GRACE_MS).toISOString(),
          expiresAt: new Date(room.terminalAt! + POSTMATCH_RETENTION_MS).toISOString(),
          nextSessionId: typeof settings.nextSessionId === 'string' ? settings.nextSessionId : null,
          players: session.results.map((p) => ({ actorId: p.actorId, nickname: p.nickname,
            isHost: p.actorId === hostActorId, connected: room.sockets.has(p.actorId), status: p.status })), serverNow: now };
        for (const socket of room.sockets.values()) socket.emit('room:postmatch', payload);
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
      const recovered: RecoveredPostmatch = {
        sessionId, terminalStatus: 'FINISHED', terminalAt: room.terminalAt,
        sockets: room.sockets, queue: Promise.resolve(), hostAbsentSince: room.hostAbsentSince,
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
    if (event.type === 'QUESTION_OPENED') {
      const eventName = room.engine.mode === 'PVP_SCORE_RACE' ? 'question:advanced' : 'round:opened';
      if (event.actorId) {
        const socket = room.sockets.get(event.actorId);
        if (socket) {
          try {
            const state = room.engine.stateFor(event.actorId, now);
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
        select: { status: true },
      });
      const status = session?.status === 'CANCELLED' ? 'CANCELLED' : 'FINISHED';
      const alreadyTerminal = room.terminalAt !== null;
      if (room.terminalStatus === null) room.terminalStatus = status;
      if (room.terminalAt === null) room.terminalAt = now;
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
        const state = room.engine.stateFor(actorId, now);
        socket.emit('room:state', state);
        if (eventName !== 'room:state') socket.emit(eventName, state);
      } catch {
        // Removed players are handled by disconnectActor.
      }
    }
  }

  private emitState(socket: RoomSocket, actorId: string, room: ActiveRoom, now: number): void {
    try {
      socket.emit('room:state', room.engine.stateFor(actorId, now));
    } catch {
      // Ignore removed players.
    }
  }

  private replaceSocket(sessionId: string, actorId: string, socket: RoomSocket): void {
    const room = this.rooms.get(sessionId);
    const existing = room?.sockets.get(actorId) ?? this.recoveredPostmatches.get(sessionId)?.sockets.get(actorId) ?? this.lobbySockets.get(sessionId)?.get(actorId);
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
            AND result."actorId" = standing.actor_id AND result."status" = 'ACTIVE'
        `;
      });
    },
  };
}
