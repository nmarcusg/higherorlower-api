/**
 * Pure, synchronous game engine for Classic and Time Attack solo.
 *
 * This module must not import Express, Prisma, the environment loader, the
 * database client or any I/O. Time is supplied by the caller (queue-processing
 * time) so the engine can be driven deterministically by a fake clock in tests.
 */

export type GameMode = 'CLASSIC' | 'TIME_ATTACK';
export type Choice = 'HIGHER' | 'LOWER';
export type EnginePhase = 'AWAITING_ANSWER' | 'REVEAL' | 'FINISHED';
export type EngineStatus = 'RUNNING' | 'FINISHED';

export const RULES_VERSION = '3.0.0';

export const CLASSIC_REVEAL_MS = 1_500;
export const TIME_ATTACK_INITIAL_MS = 60_000;
export const TIME_ATTACK_REVEAL_CORRECT_MS = 800;
export const TIME_ATTACK_REVEAL_WRONG_MS = 400;
export const TIME_ATTACK_CORRECT_BONUS_MS = 3_000;
export const TIME_ATTACK_WRONG_PENALTY_MS = 5_000;
/** The cap applies to remaining time, not total run duration. */
export const TIME_ATTACK_MAX_REMAINING_MS = 999_000;

export interface EngineItem {
  id: string;
  name: string;
  value: number;
  displayValue: string;
  imageUrl: string | null;
  sourceLabel: string;
  sourceYear: number | null;
}

export type EngineErrorCode =
  | 'UNUSABLE_CONTENT'
  | 'NO_UNEQUAL_PAIR'
  | 'STALE_QUESTION'
  | 'ALREADY_ANSWERED'
  | 'REVEAL_IN_PROGRESS'
  | 'SESSION_FINISHED'
  | 'SESSION_EXPIRED';

export class EngineError extends Error {
  readonly code: EngineErrorCode;
  readonly statusCode: number;

  constructor(code: EngineErrorCode, message: string, statusCode: number) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface PublicLeftItem {
  id: string;
  name: string;
  imageUrl: string | null;
  displayValue: string;
}

export interface PublicRightItem {
  id: string;
  name: string;
  imageUrl: string | null;
}

export interface PublicRevealedRightItem extends PublicRightItem {
  displayValue: string;
}

export interface EnginePublicState {
  sessionId: string;
  questionId: string | null;
  stateVersion: number;
  serverNow: number;
  phase: EnginePhase;
  status: EngineStatus;
  mode: GameMode;
  score: number;
  expiresAt: number | null;
  revealEndsAt: number | null;
  revealed: boolean;
  left: PublicLeftItem | null;
  right: PublicRightItem | PublicRevealedRightItem | null;
}

export interface EngineAnswerInput {
  questionId: string;
  choice: Choice;
  requestId: string;
}

export interface EngineAnswerResult {
  questionId: string;
  requestId: string;
  choice: Choice;
  correct: boolean;
  correctChoice: Choice;
  score: number;
  phase: EnginePhase;
  status: EngineStatus;
  eliminated: boolean;
  stateVersion: number;
  serverNow: number;
  expiresAt: number | null;
  revealEndsAt: number | null;
  left: PublicLeftItem;
  right: PublicRevealedRightItem;
}

export interface GameEngineConfig {
  sessionId: string;
  mode: GameMode;
  items: EngineItem[];
  startTime: number;
  /** Optional deterministic RNG in [0, 1); defaults to Math.random. */
  rng?: () => number;
}

interface InternalQuestion {
  questionId: string;
  left: EngineItem;
  right: EngineItem;
  correctChoice: Choice;
}

function correctChoiceFor(left: EngineItem, right: EngineItem): Choice {
  return right.value > left.value ? 'HIGHER' : 'LOWER';
}

export class GameEngine {
  readonly sessionId: string;
  readonly mode: GameMode;

  private readonly items: EngineItem[];
  private readonly byId: Map<string, EngineItem>;
  private readonly rng: () => number;

  private pool: string[] = [];
  private spent: string[] = [];
  private leftId = '';
  private rightId = '';
  private question: InternalQuestion | null = null;
  private questionSeq = 0;

  private _phase: EnginePhase = 'AWAITING_ANSWER';
  private _status: EngineStatus = 'RUNNING';
  private _score = 0;
  private _eliminated = false;
  private _stateVersion = 1;
  private _expiresAt: number | null = null;
  private _revealEndsAt: number | null = null;

  private readonly receiptsByRequest = new Map<string, EngineAnswerResult>();
  private readonly receiptsByQuestion = new Map<string, EngineAnswerResult>();

  constructor(config: GameEngineConfig) {
    if (config.items.length < 2) {
      throw new EngineError('UNUSABLE_CONTENT', 'This playset does not have enough items.', 422);
    }
    const distinctValues = new Set(config.items.map((item) => item.value));
    if (distinctValues.size < 2) {
      throw new EngineError(
        'UNUSABLE_CONTENT',
        'This playset does not have two distinct values to compare.',
        422,
      );
    }

    this.sessionId = config.sessionId;
    this.mode = config.mode;
    this.items = config.items;
    this.byId = new Map(config.items.map((item) => [item.id, item]));
    this.rng = config.rng ?? Math.random;

    this.pool = this.shuffle(this.items.map((item) => item.id));
    const firstLeftId = this.pool.shift();
    if (!firstLeftId) {
      throw new EngineError('UNUSABLE_CONTENT', 'This playset does not have enough items.', 422);
    }
    this.leftId = firstLeftId;
    this.rightId = this.pickRightId(this.leftId);
    this.openQuestion();

    if (this.mode === 'TIME_ATTACK') {
      this._expiresAt = config.startTime + TIME_ATTACK_INITIAL_MS;
    }
  }

  get score(): number {
    return this._score;
  }

  get eliminated(): boolean {
    return this._eliminated;
  }

  get phase(): EnginePhase {
    return this._phase;
  }

  get status(): EngineStatus {
    return this._status;
  }

  get stateVersion(): number {
    return this._stateVersion;
  }

  get expiresAt(): number | null {
    return this._expiresAt;
  }

  isFinished(): boolean {
    return this._status === 'FINISHED';
  }

  get currentQuestionId(): string | null {
    return this.question?.questionId ?? null;
  }

  private shuffle(ids: string[]): string[] {
    const copy = [...ids];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.rng() * (i + 1));
      const a = copy[i];
      const b = copy[j];
      if (a === undefined || b === undefined) continue;
      copy[i] = b;
      copy[j] = a;
    }
    return copy;
  }

  private item(id: string): EngineItem {
    const found = this.byId.get(id);
    if (!found) {
      throw new EngineError('UNUSABLE_CONTENT', 'Playset content is inconsistent.', 422);
    }
    return found;
  }

  /**
   * Select the next right-hand item: never the same item, never an equal value.
   * Recycles spent items when the live pool is exhausted, then searches again.
   */
  private pickRightId(leftId: string): string {
    const left = this.item(leftId);
    const fromPool = this.takeUnequal(this.pool, left);
    if (fromPool) return fromPool;

    this.pool = this.shuffle([...this.spent, ...this.pool]);
    this.spent = [];
    const fromRecycled = this.takeUnequal(this.pool, left);
    if (!fromRecycled) {
      throw new EngineError(
        'NO_UNEQUAL_PAIR',
        'No unequal pair is available for this playset.',
        422,
      );
    }
    return fromRecycled;
  }

  private takeUnequal(pool: string[], left: EngineItem): string | null {
    const index = pool.findIndex(
      (id) => id !== left.id && this.item(id).value !== left.value,
    );
    if (index < 0) return null;
    const [picked] = pool.splice(index, 1);
    return picked ?? null;
  }

  private openQuestion(): void {
    this.questionSeq += 1;
    const left = this.item(this.leftId);
    const right = this.item(this.rightId);
    this.question = {
      questionId: `q${this.questionSeq}`,
      left,
      right,
      correctChoice: correctChoiceFor(left, right),
    };
    this._phase = 'AWAITING_ANSWER';
    this._revealEndsAt = null;
  }

  private revealMsFor(correct: boolean): number {
    if (this.mode === 'CLASSIC') return CLASSIC_REVEAL_MS;
    return correct ? TIME_ATTACK_REVEAL_CORRECT_MS : TIME_ATTACK_REVEAL_WRONG_MS;
  }

  private finish(): void {
    if (this._status === 'FINISHED') return;
    this._status = 'FINISHED';
    this._stateVersion += 1;
    if (this._phase !== 'REVEAL') {
      this._phase = 'FINISHED';
    }
  }

  /** Explicit stop. Idempotent. */
  end(): void {
    if (this._status === 'FINISHED') return;
    this._status = 'FINISHED';
    this._phase = 'FINISHED';
    this._revealEndsAt = null;
    this._stateVersion += 1;
  }

  /**
   * Process an accepted answer at `now` (queue-processing time). Applies score and
   * any Time Attack time delta immediately; reveal is separate presentational state.
   */
  answer(input: EngineAnswerInput, now: number): EngineAnswerResult {
    const cached = this.receiptsByRequest.get(input.requestId);
    if (cached) {
      // Idempotent retry: return the cached receipt without re-scoring.
      return cached;
    }

    if (this.receiptsByQuestion.has(input.questionId)) {
      throw new EngineError('ALREADY_ANSWERED', 'This question has already been answered.', 409);
    }

    if (this._status === 'FINISHED') {
      throw new EngineError('SESSION_FINISHED', 'This game has finished.', 409);
    }

    if (this.mode === 'TIME_ATTACK' && this._expiresAt !== null && now >= this._expiresAt) {
      this.finish();
      throw new EngineError('SESSION_EXPIRED', 'Time has expired.', 409);
    }

    if (this._phase !== 'AWAITING_ANSWER' || !this.question) {
      throw new EngineError('REVEAL_IN_PROGRESS', 'Wait for the current reveal to finish.', 409);
    }

    if (this.question.questionId !== input.questionId) {
      throw new EngineError('STALE_QUESTION', 'This question is no longer active.', 409);
    }

    const question = this.question;
    const correct = input.choice === question.correctChoice;

    if (correct) {
      this._score += 1;
      if (this.mode === 'TIME_ATTACK' && this._expiresAt !== null) {
        const remaining = Math.max(0, this._expiresAt - now);
        this._expiresAt = now + Math.min(remaining + TIME_ATTACK_CORRECT_BONUS_MS, TIME_ATTACK_MAX_REMAINING_MS);
      }
    } else if (this.mode === 'TIME_ATTACK' && this._expiresAt !== null) {
      const remaining = Math.max(0, this._expiresAt - now);
      this._expiresAt = now + Math.max(0, remaining - TIME_ATTACK_WRONG_PENALTY_MS);
    }

    this._phase = 'REVEAL';
    this._revealEndsAt = now + this.revealMsFor(correct);
    this._stateVersion += 1;

    const terminal =
      (this.mode === 'CLASSIC' && !correct) ||
      (this.mode === 'TIME_ATTACK' && !correct && this._expiresAt !== null && this._expiresAt <= now);

    if (this.mode === 'CLASSIC' && !correct) {
      this._eliminated = true;
    }

    const result: EngineAnswerResult = {
      questionId: question.questionId,
      requestId: input.requestId,
      choice: input.choice,
      correct,
      correctChoice: question.correctChoice,
      score: this._score,
      phase: this._phase,
      status: this._status,
      eliminated: this.mode === 'CLASSIC' ? !correct : false,
      stateVersion: this._stateVersion,
      serverNow: now,
      expiresAt: this.mode === 'TIME_ATTACK' ? this._expiresAt : null,
      revealEndsAt: this._revealEndsAt,
      left: publicLeft(question.left),
      right: publicRevealed(question.right),
    };

    this.receiptsByRequest.set(input.requestId, result);
    this.receiptsByQuestion.set(question.questionId, result);

    if (terminal) {
      this.finish();
    }

    return result;
  }

  /**
   * Resolve reveal completion and expiry from the current deadlines. Returns true
   * when the visible state changed. Never advances a finished session.
   */
  sweep(now: number): boolean {
    if (this._status === 'RUNNING' && this.mode === 'TIME_ATTACK' && this._expiresAt !== null && now >= this._expiresAt) {
      this.finish();
      return true;
    }

    if (this._phase === 'REVEAL' && this._revealEndsAt !== null && now >= this._revealEndsAt) {
      if (this._status === 'FINISHED') {
        this._phase = 'FINISHED';
        this._stateVersion += 1;
        return true;
      }
      // Time Attack may have expired mid-reveal; finish without opening another question.
      if (this.mode === 'TIME_ATTACK' && this._expiresAt !== null && now >= this._expiresAt) {
        this.finish();
        return true;
      }
      this.advance();
      return true;
    }

    return false;
  }

  private advance(): void {
    this.spent.push(this.leftId);
    this.leftId = this.rightId;
    this.rightId = this.pickRightId(this.leftId);
    this.openQuestion();
    this._stateVersion += 1;
  }

  /** Safe client-facing state. Never includes the hidden right value. */
  publicState(now: number): EnginePublicState {
    const base = {
      sessionId: this.sessionId,
      stateVersion: this._stateVersion,
      serverNow: now,
      phase: this._phase,
      status: this._status,
      mode: this.mode,
      score: this._score,
      expiresAt: this.mode === 'TIME_ATTACK' ? this._expiresAt : null,
      revealEndsAt: this._phase === 'REVEAL' ? this._revealEndsAt : null,
    };

    if (this._phase === 'AWAITING_ANSWER' && this.question) {
      return {
        ...base,
        questionId: this.question.questionId,
        revealed: false,
        left: publicLeft(this.question.left),
        right: publicRight(this.question.right),
      };
    }

    if (this._phase === 'REVEAL' && this.question) {
      return {
        ...base,
        questionId: this.question.questionId,
        revealed: true,
        left: publicLeft(this.question.left),
        right: publicRevealed(this.question.right),
      };
    }

    return {
      ...base,
      questionId: null,
      revealed: false,
      left: null,
      right: null,
    };
  }
}

export function publicLeft(item: EngineItem): PublicLeftItem {
  return {
    id: item.id,
    name: item.name,
    imageUrl: item.imageUrl,
    displayValue: item.displayValue,
  };
}

export function publicRight(item: EngineItem): PublicRightItem {
  return {
    id: item.id,
    name: item.name,
    imageUrl: item.imageUrl,
  };
}

export function publicRevealed(item: EngineItem): PublicRevealedRightItem {
  return {
    id: item.id,
    name: item.name,
    imageUrl: item.imageUrl,
    displayValue: item.displayValue,
  };
}
