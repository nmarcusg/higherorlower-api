import { ItemDeck } from './item-deck.js';
import { randomUUID } from 'node:crypto';
import { sizedImageUrl } from '../catalog/image-url';
import type { RoomSettings, ScoringMode, StreakThreshold } from './presets';

export type EnginePhase = 'COUNTDOWN' | 'QUESTION' | 'REVEAL' | 'FINISHED';
export type EngineChoice = 'HIGHER' | 'LOWER';

export interface EngineItem {
  id: string;
  name: string;
  value: number;
  displayValue: string;
  imageUrl: string | null;
  attribution?: string | null;
  sourceLabel?: string;
  sourceYear?: number | null;
}

export interface EnginePlayerSeed {
  actorId: string;
  nickname: string;
}

export interface EngineSettings {
  countdownMs: number;
  roundCount: number;
  roundDurationMs: number;
  revealDurationMs: number;
  scoringMode: ScoringMode;
  maxHp: number;
  wrongDamage: number;
  healPerCorrect: number;
  streakThresholds: StreakThreshold[];
}

export interface QuestionView {
  id: string;
  roundNumber: number;
  left: { id: string; name: string; displayValue: string; imageUrl: string | null; attribution?: string | null };
  right: {
    id: string;
    name: string;
    displayValue?: string;
    value?: number;
    imageUrl: string | null;
    attribution?: string | null;
  };
  opensAt: number;
  closesAt: number;
  revealEndsAt: number | null;
  correctChoice?: EngineChoice;
}

export interface RoundAnswerView {
  actorId: string;
  nickname: string;
  choice: EngineChoice | null;
  correct: boolean | null;
  points: number;
  score: number;
  streak: number;
  maxStreak: number;
  hp: number;
  eliminated: boolean;
}

export interface RoundResultView {
  roundNumber: number;
  questionId: string;
  correctChoice: EngineChoice;
  rightValue: number;
  rightDisplayValue: string;
  answers: RoundAnswerView[];
  standings: StandingsEntry[];
}

export interface StandingsEntry {
  rank: number;
  actorId: string;
  nickname: string;
  score: number;
  streak: number;
  maxStreak: number;
  hp: number;
  eliminated: boolean;
  forfeitReason?: string | null;
  /** True once this player has locked in an answer for the current round. */
  answered: boolean;
  /** Score Race only: the round this player is currently on. */
  roundNumber?: number;
}

export interface WatchState {
  sessionId: string; mode: string; rulesVersion: string; status: 'RUNNING' | 'FINISHED';
  phase: EnginePhase; serverNow: number; stateVersion: number; roundNumber: number;
  totalRounds: number; roundClosesAt: number | null; matchEndsAt: number | null; phaseEndsAt: number | null;
  standings: StandingsEntry[];
  /** Same question shape players see; the right value and answer stay hidden until REVEAL. */
  question?: QuestionView | null;
}

export type SharedEngineMode = 'PVP_SPEED' | 'PVP_SPEED_STREAK' | 'PVP_SPEED_HP';

export interface EnginePublicState {
  sessionId: string;
  mode: SharedEngineMode;
  rulesVersion: string;
  status: 'RUNNING' | 'FINISHED';
  phase: EnginePhase;
  roundNumber: number;
  totalRounds: number;
  stateVersion: number;
  serverNow: number;
  startsAt: number;
  phaseEndsAt?: number | null;
  question: QuestionView | null;
  you: {
    actorId: string;
    nickname: string;
    submitted: boolean;
    choice: EngineChoice | null;
    pointsThisRound: number | null;
    score: number;
    streak: number;
    maxStreak: number;
    hp: number;
    eliminated: boolean;
  };
  standings: StandingsEntry[] | null;
  roundResult: RoundResultView | null;
  /** Safe live room progress; values, choices and correctness are never included. */
  players?: Array<{ actorId: string; nickname: string; answered: boolean; connected: boolean }>;
  answeredCount?: number;
  totalAnswerers?: number;
}

export interface AnswerAck {
  accepted: true;
  questionId: string;
  requestId: string;
  submitted: true;
  serverNow: number;
  stateVersion: number;
}

export interface EngineEvent {
  type: 'QUESTION_OPENED' | 'REVEAL' | 'FINISHED';
  stateVersion: number;
  /** Present for per-player progression (score race). */
  actorId?: string;
}

export class EngineError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'EngineError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

interface PlayerState {
  actorId: string;
  nickname: string;
  score: number;
  streak: number;
  maxStreak: number;
  hp: number;
  eliminated: boolean;
  forfeitReason: string | null;
}

interface StoredAnswer {
  choice: EngineChoice;
  receivedAt: number;
  correct: boolean;
  points: number;
}

interface QuestionInternal {
  id: string;
  roundNumber: number;
  left: EngineItem;
  right: EngineItem;
  correctChoice: EngineChoice;
  opensAt: number;
  closesAt: number;
  revealEndsAt: number | null;
}

const SCORING_BASE = 100;
const SCORING_BONUS = 900;

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * Shared-round speed engine.
 *
 * All players see the same pair and the same close deadline. Answers are accepted
 * once per actor per round; correctness and points are withheld from the public
 * state until the synchronized reveal. The runtime supplies the authoritative
 * clock and serializes calls per room.
 */
export class SpeedEngine {
  readonly sessionId: string;
  readonly rulesVersion: string;
  readonly mode: SharedEngineMode;

  private readonly settings: EngineSettings;
  private readonly deck: ItemDeck;
  private readonly players = new Map<string, PlayerState>();
  private readonly answers = new Map<string, StoredAnswer>();
  private readonly receipts = new Map<string, Map<string, AnswerAck>>();
  private readonly questionIds: () => string;

  private phaseValue: EnginePhase = 'COUNTDOWN';
  private roundIndex = 0;
  private questionValue: QuestionInternal | null = null;
  private startsAtValue: number;
  private stateVersionValue = 1;
  private finishedAtValue: number | null = null;
  private roundResultValue: RoundResultView | null = null;

  constructor(input: {
    sessionId: string;
    players: EnginePlayerSeed[];
    items: EngineItem[];
    settings: RoomSettings;
    startTime: number;
    rulesVersion: string;
    random?: () => number;
    questionIds?: () => string;
  }) {
    if (input.items.length < 2) {
      throw new EngineError(400, 'NOT_ENOUGH_ITEMS', 'The room content needs at least two items.');
    }
    if (!input.items.some((a) => input.items.some((b) => a.id !== b.id && a.value !== b.value))) {
      throw new EngineError(400, 'NOT_ENOUGH_DISTINCT_VALUES', 'The room content needs at least two distinct values.');
    }
    if (input.players.length < 2) {
      throw new EngineError(400, 'NOT_ENOUGH_PLAYERS', 'The room needs at least two players.');
    }

    this.sessionId = input.sessionId;
    this.rulesVersion = input.rulesVersion;
    this.mode =
      input.settings.mode === 'PVP_SPEED_STREAK' || input.settings.mode === 'PVP_SPEED_HP'
        ? input.settings.mode
        : 'PVP_SPEED';
    this.deck = new ItemDeck(input.items, input.random ?? Math.random);
    this.questionIds = input.questionIds ?? randomUUID;
    this.settings = {
      countdownMs: clampInt(input.settings.countdownMs, 0, 60_000),
      roundCount: clampInt(input.settings.roundCount, 1, 50),
      roundDurationMs: clampInt(input.settings.roundDurationMs, 1_000, 600_000),
      revealDurationMs: clampInt(input.settings.revealDurationMs, 0, 60_000),
      scoringMode: input.settings.scoringMode ?? 'speed',
      maxHp: clampInt(input.settings.maxHp ?? 100, 1, 100_000),
      wrongDamage: clampInt(input.settings.wrongDamage ?? 25, 0, 100_000),
      healPerCorrect: clampInt(input.settings.healPerCorrect ?? 0, 0, 100_000),
      streakThresholds: [...(input.settings.streakThresholds ?? [])].sort(
        (a, b) => a.atStreak - b.atStreak,
      ),
    };
    this.startsAtValue = input.startTime + this.settings.countdownMs;

    for (const player of input.players) {
      this.players.set(player.actorId, {
        actorId: player.actorId,
        nickname: player.nickname,
        score: 0,
        streak: 0,
        maxStreak: 0,
        hp: this.settings.maxHp,
        eliminated: false,
        forfeitReason: null,
      });
    }
  }

  get phase(): EnginePhase {
    return this.phaseValue;
  }

  get stateVersion(): number {
    return this.stateVersionValue;
  }

  get startTime(): number {
    return this.startsAtValue;
  }

  get finishedAt(): number | null {
    return this.finishedAtValue;
  }

  forfeitPlayer(actorId: string, reason = 'DISCONNECT_FORFEIT'): void {
    const player = this.players.get(actorId);
    if (!player) throw new EngineError(403, 'NOT_A_PLAYER', 'This participant is not in the room.');
    if (player.forfeitReason) return;
    player.eliminated = true;
    player.forfeitReason = reason;
    this.stateVersionValue += 1;
  }

  watchState(now: number): WatchState {
    return { sessionId: this.sessionId, mode: this.mode, rulesVersion: this.rulesVersion,
      status: this.phaseValue === 'FINISHED' ? 'FINISHED' : 'RUNNING', phase: this.phaseValue,
      serverNow: now, stateVersion: this.stateVersionValue,
      roundNumber: Math.min(this.roundIndex + 1, this.settings.roundCount), totalRounds: this.settings.roundCount,
      roundClosesAt: this.questionValue?.closesAt ?? null, matchEndsAt: null,
      phaseEndsAt: this.phaseValue === 'COUNTDOWN' ? this.startsAtValue
        : this.phaseValue === 'QUESTION' ? this.questionValue?.closesAt ?? null
        : this.phaseValue === 'REVEAL' ? this.questionValue?.revealEndsAt ?? null : null,
      standings: this.standings(), question: this.watchQuestionView() };
  }

  private watchQuestionView(): QuestionView | null {
    const question = this.questionValue;
    if (!question) return null;
    const revealed = this.phaseValue === 'REVEAL' || this.phaseValue === 'FINISHED';
    return {
      id: question.id,
      roundNumber: question.roundNumber,
      left: {
        id: question.left.id,
        name: question.left.name,
        displayValue: question.left.displayValue,
        imageUrl: sizedImageUrl(question.left.imageUrl),
        attribution: question.left.attribution ?? null,
      },
      right: {
        id: question.right.id,
        name: question.right.name,
        imageUrl: sizedImageUrl(question.right.imageUrl),
        attribution: question.right.attribution ?? null,
        ...(revealed ? { value: question.right.value, displayValue: question.right.displayValue } : {}),
      },
      opensAt: question.opensAt,
      closesAt: question.closesAt,
      revealEndsAt: question.revealEndsAt,
      ...(revealed ? { correctChoice: question.correctChoice } : {}),
    };
  }

  get roundNumber(): number {
    return this.roundIndex + 1;
  }

  /** Advance any elapsed phase. Idempotent and safe to call repeatedly. */
  sweep(now: number): EngineEvent[] {
    const events: EngineEvent[] = [];
    // Catch up through elapsed phases (late sweeps must not strand the room).
    for (let step = 0; step < 4; step += 1) {
      if (this.phaseValue === 'COUNTDOWN' && now >= this.startsAtValue) {
        this.openQuestion(this.startsAtValue, events);
        continue;
      }
      if (this.phaseValue === 'QUESTION' && this.questionValue && now >= this.questionValue.closesAt) {
        this.reveal(this.questionValue.closesAt, events);
        continue;
      }
      if (this.phaseValue === 'REVEAL' && this.questionValue?.revealEndsAt !== null &&
          this.questionValue?.revealEndsAt !== undefined && now >= this.questionValue.revealEndsAt) {
        if (this.roundIndex + 1 >= this.settings.roundCount) {
          this.finish(this.questionValue.revealEndsAt, events);
        } else {
          const opensAt = this.questionValue.revealEndsAt;
          this.roundIndex += 1;
          this.openQuestion(opensAt, events);
        }
        continue;
      }
      break;
    }
    return events;
  }

  private openQuestion(opensAt: number, events: EngineEvent[]): void {
    const pair = this.deck.pair();
    this.answers.clear();
    this.roundResultValue = null;
    this.questionValue = {
      id: this.questionIds(),
      roundNumber: this.roundIndex + 1,
      left: pair.left,
      right: pair.right,
      correctChoice: pair.right.value > pair.left.value ? 'HIGHER' : 'LOWER',
      opensAt,
      closesAt: opensAt + this.settings.roundDurationMs,
      revealEndsAt: null,
    };
    this.phaseValue = 'QUESTION';
    this.stateVersionValue += 1;
    events.push({ type: 'QUESTION_OPENED', stateVersion: this.stateVersionValue });
  }

  private streakMultiplier(streak: number): number {
    let multiplier = 1;
    for (const threshold of this.settings.streakThresholds) {
      if (streak >= threshold.atStreak) multiplier = threshold.multiplier;
    }
    return multiplier;
  }

  private reveal(at: number, events: EngineEvent[]): void {
    const question = this.questionValue;
    if (!question) return;

    for (const player of this.players.values()) {
      const answer = this.answers.get(player.actorId);
      if (player.eliminated) {
        if (answer) answer.points = 0;
        continue;
      }
      if (answer?.correct) {
        const nextStreak = player.streak + 1;
        const multiplier =
          this.settings.scoringMode === 'streak'
            ? this.streakMultiplier(nextStreak)
            : 1;
        const finalPoints = Math.floor(answer.points * multiplier);
        player.score += finalPoints;
        player.streak = nextStreak;
        player.maxStreak = Math.max(player.maxStreak, nextStreak);
        if (this.settings.scoringMode === 'hp' && this.settings.healPerCorrect > 0) {
          player.hp = Math.min(this.settings.maxHp, player.hp + this.settings.healPerCorrect);
        }
        answer.points = finalPoints;
      } else {
        player.streak = 0;
        if (this.settings.scoringMode === 'hp') {
          player.hp = Math.max(0, player.hp - this.settings.wrongDamage);
          if (player.hp === 0) player.eliminated = true;
        }
        if (answer) answer.points = 0;
      }
    }
    question.revealEndsAt = at + this.settings.revealDurationMs;
    this.phaseValue = 'REVEAL';
    this.stateVersionValue += 1;

    const standings = this.standings();
    const answers = [...this.players.values()].map((player) => {
      const answer = this.answers.get(player.actorId);
      return {
        actorId: player.actorId,
        nickname: player.nickname,
        choice: answer?.choice ?? null,
        correct: answer ? answer.correct : null,
        points: answer?.points ?? 0,
        score: player.score,
        streak: player.streak,
        maxStreak: player.maxStreak,
        hp: player.hp,
        eliminated: player.eliminated,
        forfeitReason: player.forfeitReason,
      };
    });
    this.roundResultValue = {
      roundNumber: question.roundNumber,
      questionId: question.id,
      correctChoice: question.correctChoice,
      rightValue: question.right.value,
      rightDisplayValue: question.right.displayValue,
      answers,
      standings,
    };
    events.push({ type: 'REVEAL', stateVersion: this.stateVersionValue });
  }

  private finish(at: number, events: EngineEvent[]): void {
    this.phaseValue = 'FINISHED';
    this.finishedAtValue = at;
    this.stateVersionValue += 1;
    events.push({ type: 'FINISHED', stateVersion: this.stateVersionValue });
  }

  answer(input: {
    actorId: string;
    questionId: string;
    choice: EngineChoice;
    requestId: string;
    receivedAt: number;
  }): AnswerAck {
    const player = this.players.get(input.actorId);
    if (!player) {
      throw new EngineError(403, 'NOT_A_PLAYER', 'This participant is not in the room.');
    }
    const cached = this.receiptFor(input.actorId, input.questionId, input.requestId);
    if (cached) return cached;
    if (player.eliminated) {
      throw new EngineError(409, 'ELIMINATED', 'You have been eliminated.');
    }
    const receiptKey = `${input.questionId}:${input.requestId}`;

    const question = this.questionValue;
    if (this.phaseValue !== 'QUESTION' || !question) {
      throw new EngineError(409, 'NOT_ACCEPTING_ANSWERS', 'The room is not accepting answers.');
    }
    if (question.id !== input.questionId) {
      throw new EngineError(409, 'STALE_QUESTION', 'This question is no longer active.');
    }
    if (input.receivedAt < question.opensAt) {
      throw new EngineError(409, 'QUESTION_NOT_OPEN', 'This question is not open yet.');
    }
    if (input.receivedAt >= question.closesAt) {
      throw new EngineError(409, 'DEADLINE_PASSED', 'The answer deadline has passed.');
    }
    if (this.answers.has(input.actorId)) {
      throw new EngineError(409, 'ALREADY_ANSWERED', 'You already answered this round.');
    }

    const correct = input.choice === question.correctChoice;
    const remaining = Math.max(
      0,
      Math.min(this.settings.roundDurationMs, question.closesAt - input.receivedAt),
    );
    const points = correct
      ? SCORING_BASE + Math.floor((SCORING_BONUS * remaining) / this.settings.roundDurationMs)
      : 0;
    this.answers.set(input.actorId, {
      choice: input.choice,
      receivedAt: input.receivedAt,
      correct,
      points,
    });

    const ack: AnswerAck = {
      accepted: true,
      questionId: question.id,
      requestId: input.requestId,
      submitted: true,
      serverNow: input.receivedAt,
      stateVersion: this.stateVersionValue,
    };
    const actorReceipts = this.receipts.get(input.actorId) ?? new Map<string, AnswerAck>();
    actorReceipts.set(receiptKey, ack);
    this.receipts.set(input.actorId, actorReceipts);
    return ack;
  }

  /**
   * Shared-round modes need not keep everyone waiting for the deadline once
   * every eligible player has committed an answer. The answer itself remains
   * hidden until this synchronized reveal, exactly as it is at timeout.
   */
  revealWhenAllEligibleAnswered(at: number): EngineEvent[] {
    if (this.phaseValue !== 'QUESTION' || !this.questionValue) return [];
    const eligible = [...this.players.values()].filter((player) => !player.eliminated);
    if (eligible.length === 0 || eligible.some((player) => !this.answers.has(player.actorId))) return [];
    const events: EngineEvent[] = [];
    this.reveal(at, events);
    return events;
  }

  /** Finish early when every player in the match has forfeited or been eliminated. */
  finishWhenAllEliminated(at: number): EngineEvent[] {
    if (this.phaseValue === 'FINISHED') return [];
    const players = [...this.players.values()];
    if (players.length === 0 || players.some((player) => !player.eliminated)) return [];
    const events: EngineEvent[] = [];
    this.finish(at, events);
    return events;
  }

  stateFor(actorId: string, now: number): EnginePublicState {
    const player = this.players.get(actorId);
    if (!player) {
      throw new EngineError(403, 'NOT_A_PLAYER', 'This participant is not in the room.');
    }
    const question = this.questionValue;
    const answer = this.answers.get(actorId);
    const revealed = this.phaseValue === 'REVEAL' || this.phaseValue === 'FINISHED';

    let questionView: QuestionView | null = null;
    if (question) {
      questionView = {
        id: question.id,
        roundNumber: question.roundNumber,
        left: {
          id: question.left.id,
          name: question.left.name,
          displayValue: question.left.displayValue,
          imageUrl: sizedImageUrl(question.left.imageUrl),
          attribution: question.left.attribution ?? null,
        },
        right: {
          id: question.right.id,
          name: question.right.name,
          imageUrl: sizedImageUrl(question.right.imageUrl),
          attribution: question.right.attribution ?? null,
          ...(revealed
            ? { value: question.right.value, displayValue: question.right.displayValue }
            : {}),
        },
        opensAt: question.opensAt,
        closesAt: question.closesAt,
        revealEndsAt: question.revealEndsAt,
        ...(revealed ? { correctChoice: question.correctChoice } : {}),
      };
    }

    return {
      sessionId: this.sessionId,
      mode: this.mode,
      rulesVersion: this.rulesVersion,
      status: this.phaseValue === 'FINISHED' ? 'FINISHED' : 'RUNNING',
      phase: this.phaseValue,
      roundNumber: Math.min(this.roundIndex + 1, this.settings.roundCount),
      totalRounds: this.settings.roundCount,
      stateVersion: this.stateVersionValue,
      serverNow: now,
      startsAt: this.startsAtValue,
      phaseEndsAt:
        this.phaseValue === 'COUNTDOWN'
          ? this.startsAtValue
          : this.phaseValue === 'QUESTION'
            ? this.questionValue?.closesAt ?? null
            : this.phaseValue === 'REVEAL'
              ? this.questionValue?.revealEndsAt ?? null
              : null,
      question: questionView,
      you: {
        actorId: player.actorId,
        nickname: player.nickname,
        submitted: Boolean(answer),
        choice: revealed ? answer?.choice ?? null : null,
        pointsThisRound: revealed ? answer?.points ?? 0 : null,
        score: player.score,
        streak: player.streak,
        maxStreak: player.maxStreak,
        hp: player.hp,
        eliminated: player.eliminated,
      },
      standings: revealed ? this.standings() : null,
      roundResult: revealed ? this.roundResultValue : null,
    };
  }

  /** Read-only receipt lookup; never mutates gameplay state. */
  receiptFor(actorId: string, questionId: string, requestId: string): AnswerAck | null {
    return this.receipts.get(actorId)?.get(`${questionId}:${requestId}`) ?? null;
  }

  /** Remove a kicked/left participant from future answers, standings and results. */
  removePlayer(actorId: string): void {
    this.players.delete(actorId);
    this.answers.delete(actorId);
    this.receipts.delete(actorId);
  }

  standings(): StandingsEntry[] {
    const sorted = [...this.players.values()].sort(
      (a, b) => b.score - a.score || a.actorId.localeCompare(b.actorId),
    );
    let lastScore: number | null = null;
    let rank = 0;
    return sorted.map((player, index) => {
      if (lastScore === null || player.score !== lastScore) {
        rank = index + 1;
        lastScore = player.score;
      }
      return {
        rank,
        actorId: player.actorId,
        nickname: player.nickname,
        score: player.score,
        streak: player.streak,
        maxStreak: player.maxStreak,
        hp: player.hp,
        eliminated: player.eliminated,
        forfeitReason: player.forfeitReason,
        answered: this.answers.has(player.actorId),
      };
    });
  }

  finalScores(): Array<{
    actorId: string;
    nickname: string;
    score: number;
    eliminated: boolean;
    maxStreak: number;
    finalHp: number | null;
    eliminationReason: string | null;
  }> {
    return [...this.players.values()].map((player) => ({
      actorId: player.actorId,
      nickname: player.nickname,
      score: player.score,
      eliminated: player.eliminated,
      maxStreak: player.maxStreak,
      finalHp: this.settings.scoringMode === 'hp' ? player.hp : null,
      eliminationReason: player.forfeitReason ?? (player.eliminated ? 'HP_DEPLETED' : null),
    }));
  }
}
