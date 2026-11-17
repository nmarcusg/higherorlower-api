import type { Prisma, PrismaClient } from '@prisma/client';
import { getRoomState, readRoomSettings } from './service';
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
}

const DEFAULT_TTL_MS = 7 * 86_400_000;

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
  /** One shared initialization per session; no duplicate engines per room. */
  private readonly initializations = new Map<string, Promise<ActiveRoom | null>>();
  /** Sessions closed while their room is still loading must not be resurrected. */
  private readonly closingDuringInit = new Set<string>();
  private readonly lobbySockets = new Map<string, Map<string, RoomSocket>>();
  private readonly socketOwner = new WeakMap<RoomSocket, { sessionId: string; actorId: string }>();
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

    if (view.status === 'CANCELLED' || view.status === 'FINISHED') {
      const retained = this.rooms.get(sessionId);
      const now = this.now();
      if (
        retained &&
        retained.terminalAt !== null &&
        now - retained.terminalAt < this.retryWindowMs
      ) {
        this.replaceSocket(sessionId, actorId, socket);
        retained.sockets.set(actorId, socket);
        this.socketOwner.set(socket, { sessionId, actorId });
        socket.emit('room:attached', { sessionId, roomCode: view.roomCode, state: view });
        socket.emit('room:ended', {
          sessionId,
          status: view.status,
          standings: retained.engine.standings(),
          finishedAt: view.finishedAt,
          serverNow: now,
          state: view,
        });
        return;
      }
      if (retained && retained.terminalAt !== null) {
        this.cleanupRetiredRoom(sessionId, retained, now);
      }
      socket.emit('room:ended', { sessionId, status: view.status, state: view });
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
      // Park the socket while the room is loaded.
      const pending = this.lobbySockets.get(sessionId) ?? new Map<string, RoomSocket>();
      pending.set(actorId, socket);
      this.lobbySockets.set(sessionId, pending);
      try {
        room = await this.ensureRoom(sessionId);
      } catch (err) {
        pending.delete(actorId);
        this.failSocket(socket, err);
        return;
      }
    }
    if (!room) {
      socket.emit('room:ended', { sessionId, status: view.status, state: view });
      this.scheduleDisconnect(socket);
      return;
    }
    room.sockets.set(actorId, socket);
    this.socketOwner.set(socket, { sessionId, actorId });
    this.emitState(socket, actorId, room, this.now());
    socket.emit('room:attached', {
      sessionId,
      roomCode: room.roomCode,
      state: room.engine.stateFor(actorId, this.now()),
    });
  }

  detach(socket: RoomSocket): void {
    const owner = this.socketOwner.get(socket);
    if (!owner) return;
    const room = this.rooms.get(owner.sessionId);
    if (room?.sockets.get(owner.actorId) === socket) room.sockets.delete(owner.actorId);
    const pending = this.lobbySockets.get(owner.sessionId);
    if (pending?.get(owner.actorId) === socket) pending.delete(owner.actorId);
  }

  /** Disconnect a kicked/left actor and remove them from live scoring. */
  disconnectActor(sessionId: string, actorId: string): void {
    const room = this.rooms.get(sessionId);
    if (room) {
      const socket = room.sockets.get(actorId);
      room.sockets.delete(actorId);
      room.engine.removePlayer(actorId);
      if (socket) {
        socket.emit('room:error', { code: 'REMOVED_FROM_ROOM', message: 'You were removed from the room.' });
        this.scheduleDisconnect(socket);
      }
    }
    const pending = this.lobbySockets.get(sessionId);
    const pendingSocket = pending?.get(actorId);
    if (pendingSocket) {
      pending?.delete(actorId);
      pendingSocket.emit('room:error', { code: 'REMOVED_FROM_ROOM', message: 'You were removed from the room.' });
      this.scheduleDisconnect(pendingSocket);
    }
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
      // Keep the terminal room and sockets for the bounded receipt-retry window.
      // New submissions are rejected by `answer()`; receipts remain readable.
      room.terminalStatus = status;
      room.terminalAt = this.now();
      for (const socket of room.sockets.values()) {
        socket.emit('room:ended', { sessionId, status, final: room.engine.finalScores() });
      }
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
    if (room.terminalAt !== null && now - room.terminalAt >= this.retryWindowMs) {
      this.cleanupRetiredRoom(sessionId, room, now);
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
        this.broadcastStandings(room, receivedAt);
      }
      return ack;
    });
  }

  stateFor(sessionId: string, actorId: string): EnginePublicState | ScoreRaceState | null {
    const room = this.rooms.get(sessionId);
    if (!room) return null;
    const now = this.now();
    if (room.terminalAt !== null && now - room.terminalAt >= this.retryWindowMs) {
      this.cleanupRetiredRoom(sessionId, room, now);
      return null;
    }
    try {
      return room.engine.stateFor(actorId, now);
    } catch {
      return null;
    }
  }

  async sweepOnce(): Promise<void> {
    for (const room of this.rooms.values()) {
      // Read the clock inside the queued callback; a backlog must not make a
      // sweep apply an old timestamp after a deadline has passed.
      void this.enqueue(room, () => this.processRoom(room, this.now())).catch(() => undefined);
    }
    // Receipt/terminal retention is deliberately bounded.
    this.cleanupRetired(this.now());
  }

  private cleanupRetired(now: number): void {
    for (const [sessionId, room] of this.rooms) {
      this.cleanupRetiredRoom(sessionId, room, now);
    }
  }

  private cleanupRetiredRoom(sessionId: string, room: ActiveRoom, now: number): void {
    if (room.terminalAt === null || now - room.terminalAt < this.retryWindowMs) return;
    if (this.rooms.get(sessionId) !== room) return;
    const status = room.terminalStatus ?? 'CANCELLED';
    for (const socket of room.sockets.values()) {
      socket.emit('room:closed', { sessionId, status });
      socket.disconnect(true);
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
        const payload = {
          sessionId: room.sessionId,
          status,
          standings: room.engine.standings(),
          finishedAt: finishedAt.toISOString(),
          serverNow: now,
        };
        for (const socket of room.sockets.values()) {
          socket.emit('room:ended', payload);
        }
      }
      // Retain the terminal room/engine/receipts until the retry window expires.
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
    const existing = room?.sockets.get(actorId) ?? this.lobbySockets.get(sessionId)?.get(actorId);
    if (existing && existing !== socket) existing.disconnect(true);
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

  private enqueue<T>(room: ActiveRoom, task: () => Promise<T> | T): Promise<T> {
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
        for (const standing of payload.standings) {
          await tx.gameResult.updateMany({
            where: {
              sessionId: payload.sessionId,
              actorId: standing.actorId,
              status: 'ACTIVE',
            },
            data: {
              status: 'FINALIZED',
              score: standing.score,
              eliminated: standing.eliminated,
              maxStreak: standing.maxStreak ?? 0,
              finalHp: standing.finalHp ?? null,
              eliminationReason: standing.eliminationReason ?? null,
              finishedAt: payload.finishedAt,
              credentialExpiresAt: payload.credentialExpiresAt,
            },
          });
        }
      });
    },
  };
}
