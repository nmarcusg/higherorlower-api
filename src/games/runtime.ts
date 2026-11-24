import { GameEngine } from './engine';

/**
 * In-memory session runtime.
 *
 * Every command and timer transition for a session is serialized through one
 * promise queue. The ingress `receivedAt` is irrelevant to scoring; the queue
 * processing time (from the injected clock) is authoritative. A periodic sweep
 * resolves reveal completion and expiry from the current deadlines. No Redis.
 */

export type PersistenceState = 'PENDING' | 'FINALIZING' | 'SAVED' | 'FAILED';
export type RuntimeStatus = 'RUNNING' | 'FINALIZING' | 'FINISHED' | 'CANCELLED';

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export interface RuntimeSession {
  sessionId: string;
  actorId: string;
  nickname: string;
  playsetId: string;
  kind: 'SOLO';
  hostTokenHash: string;
  credentialExpiresAt: number;
  createdAt: number;
  lastActivityAt: number;
  engine: GameEngine;
  persistence: PersistenceState;
}

export interface FinalizePayload {
  sessionId: string;
  actorId: string;
  nickname: string;
  playsetId: string;
  tokenHash: string;
  credentialExpiresAt: number;
  score: number;
  eliminated: boolean;
  finishedAt: number;
}

/** Persists terminal results + session status atomically. */
export interface SessionFinalizer {
  finalize(payload: FinalizePayload): Promise<void>;
}

export class RuntimeError extends Error {
  readonly code: 'SESSION_NOT_FOUND';

  constructor(code: 'SESSION_NOT_FOUND', message: string) {
    super(message);
    this.name = 'RuntimeError';
    this.code = code;
  }
}

export interface RuntimeOptions {
  finalizer: SessionFinalizer;
  clock?: Clock;
  sweepIntervalMs?: number;
  terminalGraceMs?: number;
  maxFinalizeAttempts?: number;
  /** Idle solo sessions are ended after this with no participant activity. */
  idleTtlMs?: number;
  /** Credentials remain valid for this long after termination. */
  credentialTtlMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

type Task<T> = (session: RuntimeSession, now: number) => T | Promise<T>;

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export class GameRuntime {
  private readonly sessions = new Map<string, RuntimeSession>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly finalizer: SessionFinalizer;
  private readonly clock: Clock;
  private readonly sweepIntervalMs: number;
  private readonly terminalGraceMs: number;
  private readonly maxFinalizeAttempts: number;
  private readonly idleTtlMs: number;
  private readonly credentialTtlMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: RuntimeOptions) {
    this.finalizer = options.finalizer;
    this.clock = options.clock ?? systemClock;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 250;
    this.terminalGraceMs = options.terminalGraceMs ?? 30_000;
    this.maxFinalizeAttempts = options.maxFinalizeAttempts ?? 5;
    this.idleTtlMs = options.idleTtlMs ?? 30 * 60_000;
    this.credentialTtlMs = options.credentialTtlMs ?? 7 * 86_400_000;
    this.sleep = options.sleep ?? realSleep;
  }

  register(session: RuntimeSession): void {
    this.sessions.set(session.sessionId, session);
  }

  get(sessionId: string): RuntimeSession | undefined {
    return this.sessions.get(sessionId);
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  size(): number {
    return this.sessions.size;
  }

  /** Read-only summary of live solo sessions for the Admin Console. */
  stats(): {
    liveSessions: number;
    running: number;
    finalizing: number;
    finished: number;
  } {
    let running = 0;
    let finalizing = 0;
    let finished = 0;
    for (const session of this.sessions.values()) {
      const status = this.statusOf(session);
      if (status === 'RUNNING') running += 1;
      else if (status === 'FINALIZING') finalizing += 1;
      else if (status === 'FINISHED') finished += 1;
    }
    return {
      liveSessions: this.sessions.size,
      running,
      finalizing,
      finished,
    };
  }

  now(): number {
    return this.clock.now();
  }

  statusOf(session: RuntimeSession): RuntimeStatus {
    if (!session.engine.isFinished()) return 'RUNNING';
    if (session.persistence === 'SAVED') return 'FINISHED';
    return 'FINALIZING';
  }

  /**
   * Record explicit participant activity for a live session. Internal sweeps,
   * reveal transitions and finalization never call this, so inactivity remains
   * meaningful for idle cleanup.
   */
  touch(sessionId: string, atTime?: number): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.lastActivityAt = atTime ?? this.clock.now();
  }

  /**
   * Serialize a command on the session queue. `atTime` overrides the processing
   * time (used by deterministic sweeps); otherwise the clock is read at dequeue.
   */
  enqueue<T>(sessionId: string, task: Task<T>, atTime?: number): Promise<T> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return Promise.reject(
        new RuntimeError('SESSION_NOT_FOUND', 'This session is not active.'),
      );
    }

    const previous = this.queues.get(sessionId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        const now = atTime ?? this.clock.now();
        try {
          return await task(session, now);
        } finally {
          if (session.engine.isFinished()) {
            await this.ensureFinalized(session).catch(() => undefined);
          }
        }
      });

    // Keep the chain alive for subsequent commands even if this one rejects.
    this.queues.set(
      sessionId,
      next.catch(() => undefined),
    );
    return next;
  }

  /** Resolve reveal/expiry transitions for every active session. */
  async sweepOnce(atTime?: number): Promise<number> {
    const now = atTime ?? this.clock.now();
    let changed = 0;
    for (const session of [...this.sessions.values()]) {
      await this.enqueue(
        session.sessionId,
        (current) => {
          let didChange = false;
          if (!current.engine.isFinished() && now - current.lastActivityAt > this.idleTtlMs) {
            // Idle solo cleanup: end via the same idempotent path as POST /end and
            // let the normal finalize path persist it. Not a total-duration cap.
            current.engine.end();
            didChange = true;
          }
          if (current.engine.sweep(now)) didChange = true;
          if (didChange) changed += 1;
          return didChange;
        },
        now,
      ).catch(() => undefined);
    }
    this.cleanupTerminal(now);
    return changed;
  }

  private cleanupTerminal(now: number): void {
    for (const [id, session] of this.sessions) {
      const persistenceDone =
        session.persistence === 'SAVED' || session.persistence === 'FAILED';
      if (
        persistenceDone &&
        session.engine.isFinished() &&
        now - session.lastActivityAt > this.terminalGraceMs
      ) {
        this.sessions.delete(id);
        this.queues.delete(id);
      }
    }
  }

  private async ensureFinalized(session: RuntimeSession): Promise<void> {
    if (session.persistence === 'SAVED') return;
    session.persistence = 'FINALIZING';

    const finishedAt = this.clock.now();
    // Credentials stay usable for a full window after termination.
    const credentialExpiresAt = finishedAt + this.credentialTtlMs;

    const payload: FinalizePayload = {
      sessionId: session.sessionId,
      actorId: session.actorId,
      nickname: session.nickname,
      playsetId: session.playsetId,
      tokenHash: session.hostTokenHash,
      credentialExpiresAt,
      score: session.engine.score,
      eliminated: session.engine.eliminated,
      finishedAt,
    };

    for (let attempt = 1; attempt <= this.maxFinalizeAttempts; attempt += 1) {
      try {
        await this.finalizer.finalize(payload);
        session.persistence = 'SAVED';
        session.credentialExpiresAt = credentialExpiresAt;
        return;
      } catch {
        if (attempt === this.maxFinalizeAttempts) {
          // Never claim the result is saved. A later trigger may retry.
          session.persistence = 'FAILED';
          return;
        }
        await this.sleep(10 * attempt);
      }
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.sweepOnce();
    }, this.sweepIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Cancel every active run (graceful shutdown / restart). */
  cancelAll(): void {
    for (const session of this.sessions.values()) {
      session.engine.end();
    }
    this.stop();
  }
}
