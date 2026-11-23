import { ItemDeck } from './item-deck.js';
import { randomUUID } from 'node:crypto';
import { sizedImageUrl } from '../catalog/image-url';
import {
  EngineError,
  type AnswerAck,
  type EngineChoice,
  type EngineEvent,
  type EngineItem,
  type EnginePlayerSeed,
  type StandingsEntry,
} from './engine';
import type { RoomSettings } from './presets';

export interface ScoreRaceQuestionView {
  id: string;
  left: { id: string; name: string; displayValue: string; imageUrl: string | null; attribution?: string | null };
  right: {
    id: string;
    name: string;
    imageUrl: string | null;
    attribution?: string | null;
    displayValue?: string;
    value?: number;
  };
  openedAt: number;
  correctChoice?: EngineChoice;
}

export interface ScoreRaceState {
  sessionId: string;
  mode: 'PVP_SCORE_RACE';
  rulesVersion: string;
  status: 'RUNNING' | 'FINISHED';
  phase: 'COUNTDOWN' | 'QUESTION' | 'FINISHED';
  roundNumber: number;
  totalRounds: number;
  answeredCount: number;
  stateVersion: number;
  serverNow: number;
  startsAt?: number;
  phaseEndsAt?: number | null;
  matchEndsAt: number;
  question: ScoreRaceQuestionView | null;
  you: {
    actorId: string;
    nickname: string;
    submitted: boolean;
    choice: EngineChoice | null;
    correct: boolean | null;
    pointsThisQuestion: number | null;
    score: number;
    streak: number;
    maxStreak: number;
    hp: number;
    eliminated: boolean;
    forfeitReason?: string | null;
  };
  standings: StandingsEntry[];
  roundResult: null;
  /** Safe live room progress; the standings field remains the score board. */
  players?: Array<{ actorId: string; nickname: string; answered: boolean; connected: boolean }>;
  totalAnswerers?: number;
}

export interface ScoreRaceAck extends AnswerAck {
  correct: boolean;
  points: number;
  score: number;
  nextQuestionAt: number;
}

interface RaceQuestion {
  id: string;
  left: EngineItem;
  right: EngineItem;
  correctChoice: EngineChoice;
  openedAt: number;
}

interface RacePlayer {
  actorId: string;
  nickname: string;
  score: number;
  answeredCount: number;
  question: RaceQuestion | null;
  feedbackUntil: number | null;
  lastAnswer: { choice: EngineChoice; correct: boolean; points: number } | null;
  receipts: Map<string, ScoreRaceAck>;
  deck: ItemDeck;
  eliminated: boolean;
  forfeitReason: string | null;
}

/**
 * Fixed-time score race.
 *
 * Every player progresses independently through private pairs from the same
 * frozen item pool. A correct answer is +1, a wrong answer is 0, and both advance
 * after the same feedback delay. Only the player's own correctness/right value is
 * revealed before the match ends; public standings contain scores only.
 */
export class ScoreRaceEngine {
  readonly sessionId: string;
  readonly rulesVersion: string;
  readonly mode = 'PVP_SCORE_RACE' as const;

  private readonly countdownMs: number;
  private readonly matchDurationMs: number;
  private readonly feedbackDelayMs: number;
  private readonly questionIds: () => string;
  private readonly players = new Map<string, RacePlayer>();
  private cachedStandings: StandingsEntry[] | null = null;
  private phaseValue: 'COUNTDOWN' | 'QUESTION' | 'FINISHED' = 'COUNTDOWN';
  private stateVersionValue = 1;
  private startsAtValue: number;
  private matchEndsAtValue: number;
  private finishedAtValue: number | null = null;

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
    if (input.items.length < 2 || !input.items.some((a) => input.items.some((b) => a.id !== b.id && a.value !== b.value))) {
      throw new EngineError(400, 'NOT_ENOUGH_DISTINCT_VALUES', 'The room needs two distinct values.');
    }
    if (input.players.length < 2) {
      throw new EngineError(400, 'NOT_ENOUGH_PLAYERS', 'The room needs at least two players.');
    }
    this.sessionId = input.sessionId;
    this.rulesVersion = input.rulesVersion;
    this.questionIds = input.questionIds ?? randomUUID;
    this.countdownMs = Math.max(0, Math.trunc(input.settings.countdownMs));
    this.matchDurationMs = Math.max(1_000, Math.trunc(input.settings.matchDurationMs ?? 300_000));
    this.feedbackDelayMs = Math.max(0, Math.trunc(input.settings.feedbackDelayMs ?? 500));
    this.startsAtValue = input.startTime + this.countdownMs;
    this.matchEndsAtValue = this.startsAtValue + this.matchDurationMs;
    for (const player of input.players) {
      this.players.set(player.actorId, {
        actorId: player.actorId,
        nickname: player.nickname,
        score: 0,
        answeredCount: 0,
        question: null,
        feedbackUntil: null,
        lastAnswer: null,
        receipts: new Map(),
        deck: new ItemDeck(input.items, input.random ?? Math.random),
        eliminated: false,
        forfeitReason: null,
      });
    }
  }

  get phase(): 'COUNTDOWN' | 'QUESTION' | 'FINISHED' {
    return this.phaseValue;
  }

  get stateVersion(): number {
    return this.stateVersionValue;
  }

  get finishedAt(): number | null {
    return this.finishedAtValue;
  }

  get roundNumber(): number {
    return 1;
  }

  get matchEndsAt(): number {
    return this.matchEndsAtValue;
  }

  forfeitPlayer(actorId: string, reason = 'DISCONNECT_FORFEIT'): void {
    const player = this.players.get(actorId);
    if (!player) throw new EngineError(403, 'NOT_A_PLAYER', 'This participant is not in the room.');
    if (player.forfeitReason) return;
    player.eliminated = true;
    player.forfeitReason = reason;
    player.question = null;
    player.feedbackUntil = null;
    this.cachedStandings = null;
    this.stateVersionValue += 1;
  }

  /** Finish early when every player in the race has forfeited or been eliminated. */
  finishWhenAllEliminated(at: number): EngineEvent[] {
    if (this.phaseValue === 'FINISHED') return [];
    const players = [...this.players.values()];
    if (players.length === 0 || players.some((player) => !player.eliminated)) return [];
    this.phaseValue = 'FINISHED';
    this.finishedAtValue = at;
    for (const player of players) {
      player.question = null;
      player.feedbackUntil = null;
    }
    this.cachedStandings = null;
    this.stateVersionValue += 1;
    return [{ type: 'FINISHED', stateVersion: this.stateVersionValue }];
  }

  watchState(now: number) {
    return { sessionId: this.sessionId, mode: this.mode, rulesVersion: this.rulesVersion,
      status: this.phaseValue === 'FINISHED' ? 'FINISHED' as const : 'RUNNING' as const,
      phase: this.phaseValue, serverNow: now, stateVersion: this.stateVersionValue,
      roundNumber: 1, totalRounds: 0, roundClosesAt: null, matchEndsAt: this.matchEndsAtValue,
      phaseEndsAt: this.phaseValue === 'COUNTDOWN' ? this.startsAtValue
        : this.phaseValue === 'FINISHED' ? null : this.matchEndsAtValue,
      standings: this.standings() };
  }

  sweep(now: number): EngineEvent[] {
    const events: EngineEvent[] = [];
    if (this.phaseValue === 'FINISHED') return events;
    if (this.phaseValue === 'COUNTDOWN') {
      if (now < this.startsAtValue) return events;
      this.phaseValue = 'QUESTION';
      for (const player of this.players.values()) {
        if (player.eliminated) continue;
        this.openQuestion(player, this.startsAtValue);
        events.push({
          type: 'QUESTION_OPENED',
          stateVersion: this.stateVersionValue,
          actorId: player.actorId,
        });
      }
    }
    if (now >= this.matchEndsAtValue) {
      this.phaseValue = 'FINISHED';
      this.finishedAtValue = this.matchEndsAtValue;
      for (const player of this.players.values()) player.question = null;
      this.stateVersionValue += 1;
      events.push({ type: 'FINISHED', stateVersion: this.stateVersionValue });
      return events;
    }
    for (const player of this.players.values()) {
      if (player.eliminated) continue;
      if (player.feedbackUntil !== null && now >= player.feedbackUntil) {
        this.openQuestion(player, player.feedbackUntil);
        events.push({
          type: 'QUESTION_OPENED',
          stateVersion: this.stateVersionValue,
          actorId: player.actorId,
        });
      }
    }
    return events;
  }

  private openQuestion(player: RacePlayer, opensAt: number): void {
    const pair = player.deck.pair();
    player.question = {
      id: this.questionIds(),
      left: pair.left,
      right: pair.right,
      correctChoice: pair.right.value > pair.left.value ? 'HIGHER' : 'LOWER',
      openedAt: opensAt,
    };
    player.feedbackUntil = null;
    player.lastAnswer = null;
    this.cachedStandings = null;
    this.stateVersionValue += 1;
  }

  answer(input: {
    actorId: string;
    questionId: string;
    choice: EngineChoice;
    requestId: string;
    receivedAt: number;
  }): ScoreRaceAck {
    const player = this.players.get(input.actorId);
    if (!player) throw new EngineError(403, 'NOT_A_PLAYER', 'This participant is not in the room.');
    // Receipts are checked before lifecycle/deadline state so a retry never
    // awards a second point even if the match/question has since advanced.
    const cached = this.receiptFor(input.actorId, input.questionId, input.requestId);
    if (cached) return cached;
    if (player.eliminated) throw new EngineError(409, 'ELIMINATED', 'You have been eliminated.');
    const receiptKey = `${input.questionId}:${input.requestId}`;
    if (this.phaseValue !== 'QUESTION' || !player.question) {
      throw new EngineError(409, 'NOT_ACCEPTING_ANSWERS', 'The race is not accepting answers.');
    }
    if (input.receivedAt >= this.matchEndsAtValue) {
      throw new EngineError(409, 'DEADLINE_PASSED', 'The match deadline has passed.');
    }
    if (player.question.id !== input.questionId) {
      throw new EngineError(409, 'STALE_QUESTION', 'This question is no longer active.');
    }
    if (input.receivedAt < player.question.openedAt) {
      throw new EngineError(409, 'QUESTION_NOT_OPEN', 'This question is not open yet.');
    }
    if (player.feedbackUntil !== null) {
      throw new EngineError(409, 'ALREADY_ANSWERED', 'You already answered this question.');
    }

    const correct = input.choice === player.question.correctChoice;
    const points = correct ? 1 : 0;
    player.score += points;
    // Answered and roundNumber are public standings fields too, so wrong
    // answers must invalidate the cache just like score changes do.
    this.cachedStandings = null;
    player.answeredCount += 1;
    player.feedbackUntil = input.receivedAt + this.feedbackDelayMs;
    player.lastAnswer = { choice: input.choice, correct, points };
    this.stateVersionValue += 1;

    const ack: ScoreRaceAck = {
      accepted: true,
      questionId: player.question.id,
      requestId: input.requestId,
      submitted: true,
      serverNow: input.receivedAt,
      stateVersion: this.stateVersionValue,
      correct,
      points,
      score: player.score,
      nextQuestionAt: player.feedbackUntil,
    };
    player.receipts.set(receiptKey, ack);
    return ack;
  }

  stateFor(actorId: string, now: number): ScoreRaceState {
    const player = this.players.get(actorId);
    if (!player) throw new EngineError(403, 'NOT_A_PLAYER', 'This participant is not in the room.');
    const revealed = player.feedbackUntil !== null;
    const question = player.question;
    return {
      sessionId: this.sessionId,
      mode: this.mode,
      rulesVersion: this.rulesVersion,
      status: this.phaseValue === 'FINISHED' ? 'FINISHED' : 'RUNNING',
      phase: this.phaseValue,
      roundNumber: player.answeredCount + 1,
      totalRounds: 0,
      answeredCount: player.answeredCount,
      stateVersion: this.stateVersionValue,
      serverNow: now,
      startsAt: this.startsAtValue,
      phaseEndsAt:
        this.phaseValue === 'COUNTDOWN'
          ? this.startsAtValue
          : this.phaseValue === 'FINISHED'
            ? null
            : this.matchEndsAtValue,
      matchEndsAt: this.matchEndsAtValue,
      question: question
        ? {
            id: question.id,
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
            openedAt: question.openedAt,
            ...(revealed ? { correctChoice: question.correctChoice } : {}),
          }
        : null,
      you: {
        actorId: player.actorId,
        nickname: player.nickname,
        submitted: revealed,
        choice: revealed ? player.lastAnswer?.choice ?? null : null,
        correct: revealed ? player.lastAnswer?.correct ?? false : null,
        pointsThisQuestion: revealed ? player.lastAnswer?.points ?? 0 : null,
        score: player.score,
        streak: 0,
        maxStreak: 0,
        hp: 100,
        eliminated: player.eliminated,
        forfeitReason: player.forfeitReason,
      },
      standings: this.standings(),
      roundResult: null,
    };
  }

  standings(): StandingsEntry[] {
    if (this.cachedStandings) return this.cachedStandings.map((entry) => ({ ...entry }));
    const sorted = [...this.players.values()].sort(
      (a, b) => b.score - a.score || a.actorId.localeCompare(b.actorId),
    );
    let lastScore: number | null = null;
    let rank = 0;
    this.cachedStandings = sorted.map((player, index) => {
      if (lastScore === null || player.score !== lastScore) {
        rank = index + 1;
        lastScore = player.score;
      }
      return {
        rank,
        actorId: player.actorId,
        nickname: player.nickname,
        score: player.score,
        streak: 0,
        maxStreak: 0,
        hp: 100,
        eliminated: player.eliminated,
        forfeitReason: player.forfeitReason,
        answered: player.feedbackUntil !== null,
        roundNumber: player.answeredCount + 1,
      };
    });
    return this.cachedStandings.map((entry) => ({ ...entry }));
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
      maxStreak: 0,
      finalHp: null,
      eliminationReason: player.forfeitReason,
    }));
  }

  /** Read-only receipt lookup; never mutates gameplay state. */
  receiptFor(actorId: string, questionId: string, requestId: string): ScoreRaceAck | null {
    return this.players.get(actorId)?.receipts.get(`${questionId}:${requestId}`) ?? null;
  }

  removePlayer(actorId: string): void {
    if (this.players.delete(actorId)) this.cachedStandings = null;
  }
}
