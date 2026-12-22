import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Subscription } from 'rxjs';
import type {
  AgentEngineId,
  ReviewDefaults,
  ReviewEffort,
  ReviewFinding,
  ReviewOutcome,
  ReviewTrigger,
  RunningReviewDto,
  SessionDiffResponse,
  SessionDto,
  UpdateSessionReviewRequest,
  UsageTotals,
} from '@claude-remote-manager/shared-types';
import {
  DEFAULT_REVIEW_ENGINE,
  ENGINE_LABELS,
  ENGINE_PROVIDERS,
  REVIEW_MODES,
  reviewDefaultModel,
  reviewEffortFor,
} from '@claude-remote-manager/shared-types';
import { AgentEngines } from '../agent/agent-engines';
import {
  AgentReviewRefused,
  AgentRunner,
  type AgentAccount,
} from '../agent/agent-runner';
import { AccountsService } from '../accounts/accounts.service';
import type { UntrustedContext } from '../agent/untrusted-context';
import { requireObject } from '../common/validation';
import { NotificationsService } from '../notifications/notifications.service';
import { pullRequestDto } from '../sessions/pull-request-dto';
import { SessionDiffService } from '../diffs/session-diff.service';
import { SessionAutomationHooks } from '../sessions/session-automation-hooks';
import {
  additionalDirectories,
  isActiveDirectory,
  SessionRepository,
  workingDirectory,
  type PullRequestRecord,
  type SessionRecord,
} from '../sessions/session.repository';
import { SessionsService } from '../sessions/sessions.service';
import { sumUsage, UsageTracker } from '../sessions/usage-tracker';
import { UsageRepository } from '../sessions/usage.repository';
import {
  ReviewDefaultsStore,
  requireReviewEffort,
  requireReviewEngine,
  requireReviewModel,
} from './review-defaults';
import {
  changedFileCount,
  changedRepositories,
  cloneFingerprint,
  cloneKey,
  cloneName,
  diffFingerprint,
  findingsContext,
  findingsMessage,
  reviewOutcomeMessage,
  parseReviewOutput,
  REVIEW_SCHEMA,
  reviewerInstructions,
  reviewPrompt,
  reviewScope,
  type ReviewScope,
} from './review-prompt';
import {
  findingsFor,
  loopDecision,
  loopNames,
  loopNote,
  loopPhase,
  loopPullRequests,
  loopRoundNames,
  pullCloneKey,
  type LoopRoundResult,
  REVIEW_LOOP_MAX_FAILURES,
  satisfies,
} from './review-loop';

/** What a session's reviewer runs with (see `ReviewsService.reviewer`). */
export interface ReviewerChoice {
  engine: AgentEngineId;
  /** The chosen engine when it was not used (see `fallbackReason`). */
  fallbackFrom: AgentEngineId | null;
  /** Why, when the server has it; `null` when it does not. */
  fallbackReason: string | null;
  /** `null`: the engine's default model. */
  model: string | null;
  effort: ReviewEffort;
}

/** What a finished review did to the session's review loop. */
type LoopRound =
  | {
      kind: 'round';
      result: LoopRoundResult;
      /** Findings that count for none of its pull requests. */
      others: boolean;
      /** Such findings above `nit`. */
      othersAbove: boolean;
    }
  | { kind: 'retry' | 'paused' };

/** A review that runs. */
interface ActiveReview {
  dto: RunningReviewDto;
  abort: AbortController;
}

/** How long a review may take. */
export const REVIEW_TIMEOUT_MS = 30 * 60_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Independent reviews of sessions' changes: a separate, read-only process
 * of the reviewer's engine (see `AgentRunner.review`, Claude Code or
 * Codex) with a model and effort of its own gets the session diff, and its
 * findings go to the session's agent as a message of the app. Started by
 * the user, by the agent, or by auto-review after a turn that changed the
 * diff.
 */
@Injectable()
export class ReviewsService
  implements OnModuleInit, OnModuleDestroy, OnApplicationBootstrap
{
  private readonly logger = new Logger('Reviews');
  /** Running reviews by session. */
  private readonly active = new Map<string, ActiveReview>();
  /** Sessions where a review is being prepared (diff computed). */
  private readonly starting = new Set<string>();
  /** Whether each session's turn was over at its last update. */
  private readonly turnOver = new Map<string, boolean>();
  /**
   * Sessions that were sent the findings of a review loop's round (the
   * message's ID) and have not run a turn with them since: the loop does
   * not take the diff as unchanged meanwhile.
   */
  private readonly findingsPending = new Map<string, string>();
  /**
   * Sessions whose last round of the loop satisfied its pull requests but
   * had findings above `nit` on other changes: after the turn on them, a
   * satisfied clone that changed gets a round (see `loopDecision`).
   */
  private readonly recheck = new Set<string>();
  /**
   * Sessions sent findings of a round that the loop goes on after (fixes,
   * or a recheck): until it decided after the turn on them, automerge
   * holds satisfied pull requests too (`SessionAutomationHooks.reviewLoopHeld`).
   */
  private readonly held = new Set<string>();
  private bootstrapTimer: ReturnType<typeof setTimeout> | null = null;
  /** Delay of the startup pass over review loops (tests shorten it). */
  loopStartupDelayMs = 15_000;
  private readonly subscriptions: Subscription[] = [];
  /** A review taking longer is stopped and fails (tests shorten it). */
  timeoutMs = REVIEW_TIMEOUT_MS;
  /** The module is shutting down: nothing starts any more. */
  private stopped = false;

  constructor(
    private readonly sessions: SessionsService,
    private readonly records: SessionRepository,
    private readonly diffs: SessionDiffService,
    private readonly usage: UsageRepository,
    private readonly runner: AgentRunner,
    private readonly hooks: SessionAutomationHooks,
    private readonly defaults: ReviewDefaultsStore,
    // Reviews run with an account of the reviewer's provider: the
    // session's when it is one, else the provider's default.
    @Optional() private readonly accounts?: AccountsService,
    // The engines of this server; without, Claude Code (`runner`) alone.
    @Optional() private readonly engines?: AgentEngines,
    // The owner learns that a review loop pauses.
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  onModuleInit(): void {
    this.hooks.runningReview = (sessionId) =>
      this.active.get(sessionId)?.dto ?? null;
    this.hooks.reviewBusy = (sessionId) =>
      this.active.has(sessionId) || this.starting.has(sessionId);
    this.hooks.requestReview = (sessionId) => this.requestByClaude(sessionId);
    this.hooks.reviewLoopChanged = (sessionId) =>
      void this.autoReview(sessionId);
    this.hooks.reviewLoopHeld = (sessionId) => this.held.has(sessionId);
    this.subscriptions.push(
      this.sessions.updates$.subscribe((session) =>
        this.sessionChanged(session),
      ),
      this.sessions.deletions$.subscribe((sessionId) => {
        this.active.get(sessionId)?.abort.abort();
        this.turnOver.delete(sessionId);
        this.findingsPending.delete(sessionId);
        this.recheck.delete(sessionId);
        this.held.delete(sessionId);
      }),
    );
  }

  /**
   * After a restart nothing else starts a review loop's round of an idle
   * session (no turn ends): a pass over the sessions with a loop does. A
   * round whose findings were being fixed is reviewed again: whether the
   * findings were taken up before the restart is not known.
   */
  onApplicationBootstrap(): void {
    this.bootstrapTimer = setTimeout(() => {
      this.bootstrapTimer = null;
      this.resumeLoops();
    }, this.loopStartupDelayMs);
    this.bootstrapTimer.unref?.();
  }

  /** See {@link onApplicationBootstrap}. */
  resumeLoops(): void {
    if (this.stopped) {
      return;
    }
    const sessions = new Set<string>();
    for (const pull of this.records.automatedOpenPullRequests()) {
      if (!pull.reviewLoop || !pull.automerge) {
        continue;
      }
      if (pull.reviewLoopState === 'fix') {
        this.records.updatePullRequest(pull.id, { reviewLoopState: 'review' });
      }
      sessions.add(pull.sessionId);
    }
    for (const sessionId of sessions) {
      if (
        this.records.get(sessionId) &&
        this.isTurnOver(this.sessions.get(sessionId))
      ) {
        void this.autoReview(sessionId);
      }
    }
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.bootstrapTimer) {
      clearTimeout(this.bootstrapTimer);
    }
    for (const subscription of this.subscriptions) {
      subscription.unsubscribe();
    }
    for (const review of this.active.values()) {
      review.abort.abort();
    }
    this.hooks.runningReview = null;
    this.hooks.reviewBusy = null;
    this.hooks.requestReview = null;
    this.hooks.reviewLoopChanged = null;
    this.hooks.reviewLoopHeld = null;
  }

  // --- Settings ------------------------------------------------------------

  getDefaults(): ReviewDefaults {
    return this.defaults.get();
  }

  updateDefaults(request: unknown): ReviewDefaults {
    return this.defaults.update(requireObject(request), (engine) =>
      this.available(engine),
    );
  }

  /** Whether the server has an engine (Claude Code alone without engines). */
  private available(engine: AgentEngineId): boolean {
    return this.engines
      ? this.engines.has(engine)
      : engine === DEFAULT_REVIEW_ENGINE;
  }

  /**
   * What a session's reviewer runs with: the session's engine, model and
   * effort, else the app's. An engine the server does not have falls back
   * to Claude Code with the app's model of it. A model of the session's
   * own counts only with the engine it belongs to; an effort the engine
   * does not offer becomes the closest one it does.
   */
  reviewer(record: SessionRecord): ReviewerChoice {
    const defaults = this.defaults.get();
    const wanted = record.reviewEngine ?? defaults.engine;
    const engine = this.available(wanted) ? wanted : DEFAULT_REVIEW_ENGINE;
    // A model without engine is from before Codex: Claude Code's.
    const modelEngine = record.reviewEngine ?? DEFAULT_REVIEW_ENGINE;
    return {
      engine,
      fallbackFrom: engine === wanted ? null : wanted,
      fallbackReason: null,
      model:
        record.reviewModel !== null && modelEngine === engine
          ? record.reviewModel
          : reviewDefaultModel(defaults, engine),
      effort: reviewEffortFor(engine, record.reviewEffort ?? defaults.effort),
    };
  }

  /**
   * The reviewer of a review starting now: {@link reviewer}, and Claude
   * Code instead when the chosen engine refuses this session's review
   * (`AgentRunner.reviewBlocked`, e.g. Codex with command rules), with
   * the reason.
   */
  private async choose(record: SessionRecord): Promise<ReviewerChoice> {
    const choice = this.reviewer(record);
    const runner = this.runnerOf(choice.engine);
    const blocked = runner.reviewBlocked?.bind(runner);
    if (choice.engine === DEFAULT_REVIEW_ENGINE || !blocked) {
      return choice;
    }
    const check = (account?: AgentAccount) =>
      blocked({
        ...(account
          ? { account: { configDir: account.configDir, main: account.main } }
          : {}),
        cwd: workingDirectory(record),
      });
    let reason: string | null;
    try {
      reason = this.accounts
        ? await this.accounts.withAccount(record.accountId, check, {
            provider: ENGINE_PROVIDERS[choice.engine],
          })
        : await check();
    } catch (failure) {
      // E.g. no account of the provider: the review fails visibly.
      this.logger.warn(
        `Could not check the ${choice.engine} reviewer of session ${record.id}: ${errorText(failure)}`,
      );
      return choice;
    }
    if (!reason) {
      return choice;
    }
    const defaults = this.defaults.get();
    return {
      engine: DEFAULT_REVIEW_ENGINE,
      fallbackFrom: choice.engine,
      fallbackReason: reason,
      model: reviewDefaultModel(defaults, DEFAULT_REVIEW_ENGINE),
      effort: reviewEffortFor(
        DEFAULT_REVIEW_ENGINE,
        record.reviewEffort ?? defaults.effort,
      ),
    };
  }

  private runnerOf(engine: AgentEngineId): AgentRunner {
    return this.engines?.has(engine)
      ? this.engines.runner(engine)
      : this.runner;
  }

  /** Changes a session's review settings; switching to `turn` may start a review. */
  updateSession(sessionId: string, request: unknown): SessionDto {
    const body = requireObject(request) as Record<string, unknown> &
      UpdateSessionReviewRequest;
    const record = this.requireRecord(sessionId);
    const patch: Partial<
      Pick<
        SessionRecord,
        'reviewMode' | 'reviewModel' | 'reviewEffort' | 'reviewEngine'
      >
    > = {};
    if (body.mode !== undefined) {
      if (!(REVIEW_MODES as readonly unknown[]).includes(body.mode)) {
        throw new BadRequestException(
          `mode must be one of ${REVIEW_MODES.join(', ')}`,
        );
      }
      patch.reviewMode = body.mode;
    }
    let reviewEngine = record.reviewEngine;
    if (body.engine !== undefined) {
      const engine =
        body.engine === null
          ? null
          : requireReviewEngine(body.engine, 'engine', (id) =>
              this.available(id),
            );
      if (engine !== record.reviewEngine) {
        patch.reviewEngine = engine;
        reviewEngine = engine;
        // A model belongs to its engine.
        patch.reviewModel = null;
      }
    }
    // The engine the session's reviewer has after this request.
    const defaultEngine = this.defaults.get().engine;
    const engine = (() => {
      const wanted = reviewEngine ?? defaultEngine;
      return this.available(wanted) ? wanted : DEFAULT_REVIEW_ENGINE;
    })();
    if (body.model !== undefined) {
      patch.reviewModel =
        body.model === null ? null : requireReviewModel(body.model, 'model');
      if (patch.reviewModel !== null && reviewEngine !== engine) {
        // The model is one of the engine it was chosen for: the session
        // keeps that engine (also when the app's default changes).
        patch.reviewEngine = engine;
      }
    }
    if (body.effort !== undefined) {
      patch.reviewEffort =
        body.effort === null
          ? null
          : requireReviewEffort(body.effort, 'effort', engine);
    } else if (patch.reviewEngine !== undefined && record.reviewEffort) {
      patch.reviewEffort = reviewEffortFor(engine, record.reviewEffort);
    }
    this.records.update(sessionId, patch);
    const session = this.sessions.get(sessionId);
    this.sessions.publishUpdate(sessionId);
    if (patch.reviewMode === 'turn' && this.isTurnOver(session)) {
      void this.autoReview(sessionId);
    }
    return this.sessions.get(sessionId);
  }

  // --- Reviews -------------------------------------------------------------

  /** Starts a review by the user (409 when one runs or nothing changed). */
  async start(sessionId: string): Promise<RunningReviewDto> {
    const record = this.requireRecord(sessionId);
    this.requireReviewable(record);
    if (this.active.has(sessionId) || this.starting.has(sessionId)) {
      throw new ConflictException('A review of this session is running');
    }
    this.starting.add(sessionId);
    try {
      const diff = await this.diffs.sessionDiff(sessionId);
      if (changedRepositories(diff).length === 0) {
        throw new ConflictException(
          'The session has no changes to review (against the base branches)',
        );
      }
      // Chosen first (it may probe the engine for a while): the checks
      // below see the session as it is when the reviewer starts.
      const choice = await this.choose(this.requireRecord(sessionId));
      // Archived, cleaned up or stopping meanwhile?
      const current = this.requireRecord(sessionId);
      this.requireReviewable(current);
      if (this.stopped) {
        throw new ConflictException('The server is stopping');
      }
      return this.launch(current, diff, 'manual', choice, reviewScope(diff));
    } finally {
      this.starting.delete(sessionId);
      if (!this.active.has(sessionId) && this.records.get(sessionId)) {
        // No review: PR automation that waited looks again.
        this.sessions.publishUpdate(sessionId);
      }
    }
  }

  /**
   * Claude's tool `request_review`: starts a review unless the session's
   * mode is off, one runs, or nothing changed since the last review.
   * Returns what Claude is told; throws with the
   * reason when it is refused.
   */
  async requestByClaude(sessionId: string): Promise<string> {
    const record = this.requireRecord(sessionId);
    if (record.reviewMode === 'off') {
      throw new Error(
        'The user turned independent reviews off for this session. The user can start one with "Review now" or change the review mode in the session\'s details; do not call this tool again in this session.',
      );
    }
    if (this.active.has(sessionId) || this.starting.has(sessionId)) {
      throw new Error(
        'A review of this session already runs; its findings will come as a message of the app.',
      );
    }
    if (!record.directories.some((directory) => directory.kind === 'clone')) {
      throw new Error(
        'This session has no repository, so there is nothing to review; do not call this tool again in this session.',
      );
    }
    if (!this.reviewable(record)) {
      throw new Error(
        'The session cannot be reviewed now (being prepared, archived, or its clones are not all there).',
      );
    }
    this.starting.add(sessionId);
    try {
      const diff = await this.diffs.sessionDiff(sessionId);
      if (changedRepositories(diff).length === 0) {
        throw new Error(
          'The session has no changes against the base branches: nothing to review.',
        );
      }
      const reviewedAlready = (record: SessionRecord) => {
        if (record.reviewedDiff === diffFingerprint(diff)) {
          throw new Error(
            'Exactly these changes were reviewed already (committing or rebasing does not count as a change); no new review.',
          );
        }
      };
      reviewedAlready(this.requireRecord(sessionId));
      // The checks again after choosing (it may take a while, see `start`).
      const choice = await this.choose(this.requireRecord(sessionId));
      const current = this.requireRecord(sessionId);
      reviewedAlready(current);
      if (
        current.reviewMode === 'off' ||
        !this.reviewable(current) ||
        this.stopped
      ) {
        throw new Error('The session cannot be reviewed now.');
      }
      const review = this.launch(
        current,
        diff,
        'claude',
        choice,
        reviewScope(diff),
      );
      return `The independent review started (${ENGINE_LABELS[review.engine]}, model ${review.model ?? 'its default'}, effort ${review.effort}, ${review.fileCount} changed files). Its findings will come as a message of the app, usually within minutes. End your turn now, or say with set_waiting_state "work" that you wait for the review.`;
    } finally {
      this.starting.delete(sessionId);
      if (!this.active.has(sessionId) && this.records.get(sessionId)) {
        this.sessions.publishUpdate(sessionId);
      }
    }
  }

  /** Stops the running review (409 without). */
  cancel(sessionId: string): void {
    this.requireRecord(sessionId);
    const review = this.active.get(sessionId);
    if (!review) {
      throw new ConflictException('No review of this session is running');
    }
    review.abort.abort();
  }

  private launch(
    record: SessionRecord,
    diff: SessionDiffResponse,
    trigger: ReviewTrigger,
    choice: ReviewerChoice,
    scope: ReviewScope,
  ): RunningReviewDto {
    const { engine, fallbackFrom, fallbackReason, model, effort } = choice;
    const dto: RunningReviewDto = {
      id: randomUUID(),
      trigger,
      engine,
      fallbackFrom,
      fallbackReason,
      model,
      effort,
      startedAt: new Date().toISOString(),
      fileCount: changedFileCount(scope),
    };
    const abort = new AbortController();
    this.active.set(record.id, { dto, abort });
    // The session shows the review as running (and waits for it once its
    // turn is over) before its card appears.
    this.sessions.reviewChanged(record.id);
    this.sessions.recordEvent(record.id, {
      type: 'review.started',
      reviewId: dto.id,
      trigger,
      engine,
      fallbackFrom,
      fallbackReason,
      model,
      effort,
      fileCount: dto.fileCount,
      repositories: scope.reviewed.map((repository) =>
        cloneName(repository, [...scope.reviewed, ...scope.context]),
      ),
      ...(scope.context.length > 0
        ? {
            contextRepositories: scope.context.map((repository) =>
              cloneName(repository, [...scope.reviewed, ...scope.context]),
            ),
          }
        : {}),
    });
    this.logger.log(
      `Review ${dto.id} of session ${record.id} started (${trigger}, ${engine}${fallbackFrom ? ` instead of ${fallbackFrom}` : ''}, ${model ?? 'default model'}, ${effort})`,
    );
    void this.run(record, diff, scope, dto, abort)
      .catch((failure: unknown) =>
        this.logger.error(
          `Review ${dto.id} of session ${record.id} broke: ${errorText(failure)}`,
        ),
      )
      .finally(() => this.ended(record.id, dto.id));
    return dto;
  }

  /**
   * A review is over (its findings delivered, or it failed): the session is
   * free for the PR automation, and auto-review looks whether the diff
   * changed meanwhile (e.g. by a turn that ended while the review ran).
   */
  private ended(sessionId: string, reviewId: string): void {
    if (this.active.get(sessionId)?.dto.id === reviewId) {
      this.active.delete(sessionId);
    }
    if (this.stopped || !this.records.get(sessionId)) {
      return;
    }
    const session = this.sessions.get(sessionId);
    this.sessions.reviewChanged(sessionId);
    if (this.isTurnOver(session)) {
      // Auto-review or the review loop (both look whether they want one).
      void this.autoReview(sessionId);
    }
  }

  /**
   * Runs the reviewer and hands its findings to Claude. The review counts
   * as running (see `reviewBusy`) until the findings were delivered.
   */
  private async run(
    record: SessionRecord,
    diff: SessionDiffResponse,
    scope: ReviewScope,
    dto: RunningReviewDto,
    abort: AbortController,
  ): Promise<void> {
    const sessionId = record.id;
    const started = Date.now();
    let outcome: ReviewOutcome = 'failed';
    let summary: string | null = null;
    let findings: ReviewFinding[] = [];
    let error: string | null = null;
    let usage: UsageTotals | null = null;
    let durationMs = 0;
    // What the reviewer reported it ran with, if it differs.
    // What the reviewer ran with where it differs from the start (the
    // model and effort it reported; Claude Code when the engine refused).
    const ranWith: {
      engine?: AgentEngineId;
      fallbackFrom?: AgentEngineId | null;
      fallbackReason?: string | null;
      model?: string | null;
      effort?: ReviewEffort | null;
    } = {};
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, this.timeoutMs);
    timer.unref?.();
    try {
      let accountId: string | null = null;
      const review = (account?: AgentAccount & { id: string }) => {
        accountId = account?.id ?? null;
        return this.runnerOf(dto.engine).review({
          ...(account
            ? { account: { configDir: account.configDir, main: account.main } }
            : {}),
          cwd: workingDirectory(record),
          additionalDirectories: additionalDirectories(record),
          model: dto.model,
          effort: dto.effort as ReviewEffort,
          prompt: reviewPrompt(diff, undefined, scope),
          instructions: reviewerInstructions(dto.engine),
          schema: REVIEW_SCHEMA,
          signal: abort.signal,
        });
      };
      // With an account of the reviewer's provider (the session's own if
      // it is one, else the provider's default), in use meanwhile.
      const withAccount = () =>
        this.accounts
          ? this.accounts.withAccount(record.accountId, review, {
              provider: ENGINE_PROVIDERS[dto.engine],
            })
          : review();
      let result;
      try {
        result = await withAccount();
      } catch (failure) {
        if (
          !(failure instanceof AgentReviewRefused) ||
          dto.engine === DEFAULT_REVIEW_ENGINE
        ) {
          throw failure;
        }
        // Refused when it was about to start (e.g. rules written since the
        // review was chosen): Claude Code instead, as when choosing.
        const defaults = this.defaults.get();
        Object.assign(ranWith, {
          engine: DEFAULT_REVIEW_ENGINE,
          fallbackFrom: dto.engine,
          fallbackReason: failure.message,
          model: reviewDefaultModel(defaults, DEFAULT_REVIEW_ENGINE),
          effort: reviewEffortFor(DEFAULT_REVIEW_ENGINE, dto.effort),
        });
        Object.assign(dto, ranWith);
        this.logger.log(
          `Review ${dto.id} of session ${sessionId} runs with Claude Code: ${failure.message}`,
        );
        this.sessions.reviewChanged(sessionId);
        this.sessions.recordEvent(sessionId, {
          type: 'review.switched',
          reviewId: dto.id,
          engine: dto.engine,
          fallbackFrom: dto.fallbackFrom,
          fallbackReason: dto.fallbackReason,
          model: dto.model,
          effort: dto.effort,
        });
        result = await withAccount();
      }
      durationMs = result.durationMs;
      if (result.model !== undefined && result.model !== dto.model) {
        ranWith.model = result.model;
      }
      if (result.effort !== undefined && result.effort !== dto.effort) {
        ranWith.effort = result.effort;
      }
      const byModel = new UsageTracker().consume(result.modelUsage);
      if (Object.keys(byModel).length > 0) {
        usage = sumUsage(Object.values(byModel));
        if (this.records.get(sessionId)) {
          this.usage.record(
            sessionId,
            null,
            byModel,
            new Date(),
            dto.id,
            accountId,
          );
        }
      }
      const parsed = result.error ? null : parseReviewOutput(result.output);
      if (abort.signal.aborted) {
        // Stopped, though the process still answered.
        throw new Error('aborted');
      }
      if (parsed) {
        outcome = 'finished';
        summary = parsed.summary;
        findings = parsed.findings;
      } else {
        error = result.error ?? 'The reviewer gave no usable answer';
      }
    } catch (failure) {
      durationMs ||= Date.now() - started;
      if (timedOut) {
        error = `The review took longer than ${Math.round(this.timeoutMs / 60_000)} minutes and was stopped`;
      } else if (abort.signal.aborted) {
        outcome = 'cancelled';
      } else {
        error = errorText(failure);
      }
    } finally {
      clearTimeout(timer);
    }
    const current = this.records.get(sessionId);
    if (!current) {
      // Deleted meanwhile.
      return;
    }
    let messageId: string | null = null;
    if (outcome === 'finished' && scope.context.length === 0) {
      // Only a review of all changes: one of the loop's leaves the
      // context unreviewed.
      this.records.update(sessionId, { reviewedDiff: diffFingerprint(diff) });
    }
    // A round satisfies the loop only for what the session has now: its
    // turn is over and the diff is still the one reviewed (a turn that ran
    // meanwhile, e.g. on the owner's message, may have added work).
    const now =
      outcome === 'finished' && loopPullRequests(current).length > 0
        ? await this.settledDiff(sessionId)
        : null;
    const loop = this.loopRound(
      this.records.get(sessionId) ?? current,
      dto,
      outcome,
      findings,
      diff,
      scope,
      now,
      error,
    );
    const fixing = loop?.kind === 'round' && loop.result.fix.length > 0;
    if (loop?.kind === 'round') {
      this.recheck.delete(sessionId);
    }
    const recheck = loop?.kind === 'round' && !fixing && loop.othersAbove;
    if (outcome === 'finished' && findings.length > 0) {
      const note =
        loop?.kind === 'round' &&
        loop.result.fix.length + loop.result.done.length > 0
          ? loopNote(
              loop.result,
              loop.others,
              loop.result.fix.length > 0 || loop.othersAbove,
            )
          : null;
      const findingsId = randomUUID();
      if (fixing || recheck) {
        // Before sending: the turn the message starts takes it up.
        this.findingsPending.set(sessionId, findingsId);
        this.held.add(sessionId);
      }
      if (recheck) {
        this.recheck.add(sessionId);
      }
      messageId = await this.deliver(current, dto, 'findings', findingsId, {
        text: [
          findingsMessage(
            findings.length,
            dto.engine,
            ranWith.model ?? dto.model,
            ranWith.effort ?? dto.effort,
          ),
          ...(note ? [note] : []),
        ].join('\n\n'),
        untrusted: findingsContext(summary, findings),
      });
      if (!messageId) {
        this.findingsPending.delete(sessionId);
        this.recheck.delete(sessionId);
        this.held.delete(sessionId);
        if (loop?.kind === 'round' && fixing) {
          // Claude did not get them: nothing to wait for.
          this.pauseLoop(
            this.records.get(sessionId) ?? current,
            `the findings of ${loopRoundNames(loop.result.fix)} could not be sent to Claude`,
          );
        }
      }
    } else if (dto.trigger === 'claude') {
      // Claude waits for the review it asked for: it learns the outcome.
      messageId = await this.deliver(current, dto, 'result', randomUUID(), {
        text: reviewOutcomeMessage(outcome),
      });
    }
    this.sessions.recordEvent(sessionId, {
      type: 'review.finished',
      reviewId: dto.id,
      outcome,
      summary,
      findings,
      error,
      durationMs,
      usage,
      messageId,
      ...ranWith,
    });
    this.logger.log(
      `Review ${dto.id} of session ${sessionId} ${outcome}${outcome === 'finished' ? ` with ${findings.length} findings` : ''}${error ? `: ${error}` : ''}`,
    );
  }

  /**
   * Sends a review's findings (or, for a review Claude asked for, its
   * outcome) to Claude; the message's ID, `null` if it was not sent. Never
   * to an archived session, and for a review that started by itself
   * (auto-review, Claude's request) not to a session that ended meanwhile
   * (it would continue it): the card shows the result.
   */
  private async deliver(
    record: SessionRecord,
    dto: RunningReviewDto,
    what: 'findings' | 'result',
    id: string,
    message: { text: string; untrusted?: UntrustedContext },
  ): Promise<string | null> {
    const sessionId = record.id;
    if (
      record.archivedAt !== null ||
      (dto.trigger !== 'manual' && record.status === 'finished')
    ) {
      this.sessions.recordEvent(sessionId, {
        type: 'notice',
        level: 'info',
        text: `The session ${record.archivedAt !== null ? 'was archived' : 'ended'}: the review's ${what} ${what === 'findings' ? 'were' : 'was'} not sent to Claude.`,
      });
      return null;
    }
    try {
      await this.sessions.sendMessage(sessionId, {
        id,
        text: message.text,
        origin: 'app',
        ...(message.untrusted ? { untrusted: message.untrusted } : {}),
      });
      return id;
    } catch (failure) {
      this.logger.warn(
        `The ${what} of review ${dto.id} could not go to session ${sessionId}: ${errorText(failure)}`,
      );
      this.sessions.recordEvent(sessionId, {
        type: 'notice',
        level: 'warning',
        text: `The review's ${what} could not be sent to Claude: ${errorText(failure)}`,
      });
      return null;
    }
  }

  // --- Auto-review -----------------------------------------------------------

  /**
   * Whether the session's turn is over in the sense of auto-review: it
   * waits for a message, or only for what Claude goes on with by itself.
   */
  private isTurnOver(session: SessionDto): boolean {
    return (
      session.status === 'waiting' &&
      this.sessions.acceptsAppMessage(session.id)
    );
  }

  private sessionChanged(session: SessionDto): void {
    if (session.archivedAt !== null) {
      // Archiving ends the session and may remove its clones.
      this.active.get(session.id)?.abort.abort();
    }
    const pending = this.findingsPending.get(session.id);
    if (
      pending &&
      session.status === 'running' &&
      !this.sessions.messageWaiting(session.id, pending)
    ) {
      // A turn runs with the findings sent before.
      this.findingsPending.delete(session.id);
    }
    const over = this.isTurnOver(session);
    const before = this.turnOver.get(session.id) ?? false;
    this.turnOver.set(session.id, over);
    const holding =
      this.held.has(session.id) && !this.findingsPending.has(session.id);
    if (over && (!before || holding)) {
      // Auto-review or the review loop (both look whether they want one);
      // while the loop holds automerge, again on each update until it
      // decided (e.g. once the clones are ready).
      void this.autoReview(session.id);
    } else if (
      this.held.has(session.id) &&
      (session.status === 'finished' || session.archivedAt !== null)
    ) {
      // No turn follows that the loop could decide after (findings still
      // queued are not taken up by an ended session either).
      this.findingsPending.delete(session.id);
      void this.diffs.sessionDiff(session.id).then(
        (diff) => this.releaseHold(session.id, diff),
        () => this.releaseHold(session.id, null),
      );
    }
  }

  /**
   * Stores `review` for the satisfied pull requests of the loop whose
   * clone changed since their last round (`diff`; `null` when it cannot
   * be read: all satisfied ones), so automerge waits for a round.
   */
  private reopenChanged(
    record: SessionRecord,
    diff: SessionDiffResponse | null,
  ): void {
    const reviewable = diff
      ? new Set(this.loopScope(record, diff).reviewed.map(cloneKey))
      : null;
    let changed = false;
    for (const pull of loopPullRequests(record)) {
      if (loopPhase(pull) !== 'done') {
        continue;
      }
      const key = diff ? pullCloneKey(pull, diff) : null;
      if (
        diff === null ||
        (key !== null &&
          reviewable?.has(key) &&
          pull.reviewLoopDiff !== cloneFingerprint(diff, key))
      ) {
        this.records.updatePullRequest(pull.id, { reviewLoopState: 'review' });
        changed = true;
      }
    }
    if (changed) {
      this.sessions.publishUpdate(record.id);
    }
  }

  /**
   * Ends the loop's hold on automerge without a decision after the turn
   * (the diff could not be read, or the session ended): satisfied pull
   * requests whose clone changed go back to `review` first.
   */
  private releaseHold(
    sessionId: string,
    diff: SessionDiffResponse | null,
  ): void {
    if (!this.held.has(sessionId) || this.findingsPending.has(sessionId)) {
      return;
    }
    const record = this.records.get(sessionId);
    this.held.delete(sessionId);
    this.recheck.delete(sessionId);
    if (record) {
      this.reopenChanged(record, diff);
    }
  }

  /**
   * Starts a review once a turn is over, if the session wants one: a round
   * of the review loop of its pull requests (see {@link loopDecision}), or
   * else an auto-review (mode `turn`) if the diff changed since the last
   * review. Pauses the loop when the findings of its last round left the
   * diff unchanged.
   */
  private async autoReview(sessionId: string): Promise<void> {
    if (
      this.stopped ||
      this.active.has(sessionId) ||
      this.starting.has(sessionId)
    ) {
      return;
    }
    const record = this.records.get(sessionId);
    if (
      !record ||
      !this.reviewable(record) ||
      (record.reviewMode !== 'turn' && loopPullRequests(record).length === 0)
    ) {
      return;
    }
    this.starting.add(sessionId);
    try {
      let diff: SessionDiffResponse;
      try {
        diff = await this.diffs.sessionDiff(sessionId);
      } catch (failure) {
        this.releaseHold(sessionId, null);
        throw failure;
      }
      const fingerprint = diffFingerprint(diff);
      const recheck = this.recheck.has(sessionId);
      // The loop compares each pull request's own clone.
      const pullFingerprint = (pull: PullRequestRecord) => {
        const key = pullCloneKey(pull, diff);
        return key === null ? '' : cloneFingerprint(diff, key);
      };
      // What the session (still) wants now, before and after choosing the
      // reviewer (which may take a while, see `start`).
      const wanted = (
        record: SessionRecord | undefined,
      ): ReviewTrigger | 'stall' | 'empty' | null => {
        if (
          this.stopped ||
          !record ||
          !this.reviewable(record) ||
          // A turn started meanwhile: the review follows its end.
          !this.isTurnOver(this.sessions.get(sessionId))
        ) {
          return null;
        }
        // Only pull requests whose clone a round can review take part
        // (one without changes would want a round forever); a pause holds
        // them all.
        const pulls = loopPullRequests(record);
        const reviewable = new Set(
          this.loopScope(record, diff).reviewed.map(cloneKey),
        );
        const inScope = (pull: PullRequestRecord) => {
          const key = pullCloneKey(pull, diff);
          return key !== null && reviewable.has(key);
        };
        const paused = pulls.some(
          (pull) =>
            pull.reviewLoopPaused !== null || pull.automergeHeldAt !== null,
        );
        if (
          !paused &&
          !this.findingsPending.has(sessionId) &&
          pulls.some((pull) => loopPhase(pull) === 'fix' && !inScope(pull))
        ) {
          // Its findings were taken up, but its clone has nothing left to
          // review (reverted, or its diff failed): the owner decides.
          return 'empty';
        }
        const loop = paused
          ? 'wait'
          : loopDecision(
              pulls.filter(inScope),
              pullFingerprint,
              this.findingsPending.has(sessionId),
              recheck,
            );
        if (loop === 'review') {
          return 'loop';
        }
        if (loop === 'stall') {
          return 'stall';
        }
        if (loop !== null || loopPullRequests(record).length > 0) {
          // The loop decides: a review now would count as one of its
          // rounds (also once it is satisfied: no further round).
          return null;
        }
        return record.reviewMode === 'turn' &&
          changedRepositories(diff).length > 0 &&
          record.reviewedDiff !== fingerprint
          ? 'auto'
          : null;
      };
      const before = wanted(this.records.get(sessionId));
      if (before === 'loop') {
        // Stored, so a stopped or failed round is retried and automerge
        // waits: the satisfied clones that changed need the round.
        this.reopenChanged(this.requireRecord(sessionId), diff);
      }
      if (
        !this.findingsPending.has(sessionId) &&
        // Not while a turn runs (e.g. the owner turned a loop on): the
        // loop decides after the turn on the findings.
        this.isTurnOver(this.sessions.get(sessionId))
      ) {
        // The turn on the findings is over: looked at once (a round that
        // starts now keeps automerge waiting as a running review). Without
        // a round (e.g. the loop pauses), satisfied clones it changed are
        // stored as `review` before automerge may merge them.
        if (this.held.has(sessionId) && before !== 'loop') {
          this.reopenChanged(this.requireRecord(sessionId), diff);
        }
        this.recheck.delete(sessionId);
        this.held.delete(sessionId);
      }
      if (before === 'stall' || before === 'empty') {
        const record = this.requireRecord(sessionId);
        const empty = this.emptyReason(record, diff);
        this.pauseLoop(
          record,
          before === 'stall'
            ? 'Claude changed nothing after the findings of the last round'
            : empty.reason,
          before === 'stall' || empty.reviewNowHelps,
        );
        return;
      }
      if (!before) {
        return;
      }
      const choice = await this.choose(this.requireRecord(sessionId));
      const current = this.records.get(sessionId);
      const trigger = wanted(current);
      if (!current || !trigger || trigger === 'stall' || trigger === 'empty') {
        return;
      }
      this.launch(
        current,
        diff,
        trigger,
        choice,
        trigger === 'loop' ? this.loopScope(current, diff) : reviewScope(diff),
      );
    } catch (failure) {
      this.logger.warn(
        `Auto-review of session ${sessionId} could not start: ${errorText(failure)}`,
      );
    } finally {
      this.starting.delete(sessionId);
      // Waiting PR automation looks again.
      if (
        !this.stopped &&
        !this.active.has(sessionId) &&
        this.records.get(sessionId)
      ) {
        this.sessions.publishUpdate(sessionId);
      }
    }
  }

  // --- Review loop -----------------------------------------------------------

  /**
   * What a round of the review loop reviews: the clones of the pull
   * requests whose loop is on; the session's other changes are context.
   */
  private loopScope(
    record: SessionRecord,
    diff: SessionDiffResponse,
  ): ReviewScope {
    const keys = new Set<string>();
    for (const pull of loopPullRequests(record)) {
      const key = pullCloneKey(pull, diff);
      if (key !== null) {
        keys.add(key);
      }
    }
    return reviewScope(diff, keys);
  }

  /**
   * Why a pull request of the loop with findings has no clone a round can
   * review (see `wanted` in {@link autoReview}).
   */
  private emptyReason(
    record: SessionRecord,
    diff: SessionDiffResponse,
  ): { reason: string; reviewNowHelps: boolean } {
    const reviewed = new Set(
      this.loopScope(record, diff).reviewed.map(cloneKey),
    );
    const reasons = loopPullRequests(record)
      .filter((pull) => loopPhase(pull) === 'fix')
      .flatMap((pull) => {
        const key = pullCloneKey(pull, diff);
        if (key !== null && reviewed.has(key)) {
          return [];
        }
        const name = `${pull.repositoryName}#${pull.number}`;
        const clone = diff.repositories.find(
          (repository) => cloneKey(repository) === key,
        );
        if (!clone) {
          return [`no clone of the session matches ${name}`];
        }
        if (clone.state !== 'ok') {
          return [
            `the diff of the clone of ${name} could not be read${clone.message ? ` (${clone.message})` : ''}`,
          ];
        }
        return [
          `after the findings of the last round, the clone of ${name} has no changes left to review`,
        ];
      });
    return {
      reason: reasons.join('; '),
      // An unreadable diff may be read next time (e.g. a git lock).
      reviewNowHelps: reasons.some((reason) =>
        reason.includes('could not be read'),
      ),
    };
  }

  /**
   * Counts a review that ended as a round of the review loop of the pull
   * requests whose clone it reviewed: a finished review (whoever started
   * it) moves each of them to `fix` with findings above `nit` on its own
   * clone (or that the reviewer did not place on one), else to `done` (or
   * back to `review` when its clone changed since the review started); a
   * failed review of the loop is retried once, then (or when it was
   * stopped) the loop pauses. `null` when the session has no loop (or the
   * review did not count). `now`: the session diff once the review ended,
   * `null` when a turn runs (or it cannot be read).
   */
  private loopRound(
    record: SessionRecord,
    dto: RunningReviewDto,
    outcome: ReviewOutcome,
    findings: ReviewFinding[],
    diff: SessionDiffResponse,
    scope: ReviewScope,
    now: SessionDiffResponse | null,
    error: string | null,
  ): LoopRound | null {
    const pulls = loopPullRequests(record);
    if (pulls.length === 0 || record.archivedAt !== null || this.stopped) {
      // Stopped by a shutdown: the round runs again after the restart.
      return null;
    }
    const names = loopNames(pulls);
    if (outcome === 'finished') {
      const reviewed = new Set(scope.reviewed.map(cloneKey));
      const result: LoopRoundResult = { fix: [], done: [] };
      const outdated: PullRequestRecord[] = [];
      const counted = new Set<ReviewFinding>();
      // Findings that count for each pull request.
      const ownCount = new Map<number, number>();
      let stillDone = 0;
      for (const pull of pulls) {
        const key = pullCloneKey(pull, diff);
        if (key === null || !reviewed.has(key)) {
          // Its clone was not reviewed (no changes, or turned on later).
          continue;
        }
        const own = findingsFor(key, findings, diff);
        for (const finding of own) {
          counted.add(finding);
        }
        ownCount.set(pull.id, own.length);
        const fingerprint = cloneFingerprint(diff, key);
        const done = satisfies(own);
        const wasDone = loopPhase(pull) === 'done';
        const changed =
          done && (now === null || cloneFingerprint(now, key) !== fingerprint);
        // A round also ends a pause of the loop (not the owner's question).
        this.records.updatePullRequest(pull.id, {
          reviewLoopState: changed ? 'review' : done ? 'done' : 'fix',
          reviewLoopRound: pull.reviewLoopRound + 1,
          reviewLoopDiff: fingerprint,
          reviewLoopFailures: 0,
          reviewLoopPaused: null,
        });
        const updated = this.records.pullRequest(pull.id) ?? pull;
        if (changed) {
          outdated.push(updated);
        } else if (!done) {
          result.fix.push(updated);
        } else if (!wasDone || own.length > 0) {
          // Announced when newly satisfied or with nits of its own.
          result.done.push(updated);
        } else {
          stillDone++;
        }
      }
      if (
        outdated.length + result.done.length + result.fix.length + stillDone ===
        0
      ) {
        return null;
      }
      // A pause of one with findings whose clone the round could not
      // review stays (the owner's message ends it), and as the pause of the
      // session's loop it holds them all; else a round ends any pause.
      // Failures are the session's: reset for all.
      const kept = pulls.find((pull) => {
        const key = pullCloneKey(pull, diff);
        return (
          pull.reviewLoopPaused !== null &&
          loopPhase(pull) === 'fix' &&
          (key === null || !reviewed.has(key))
        );
      })?.reviewLoopPaused;
      for (const pull of pulls) {
        this.records.updatePullRequest(pull.id, {
          reviewLoopPaused: kept ?? null,
          reviewLoopFailures: 0,
        });
      }
      if (!kept) {
        // The session's pause ended: also where it was kept on a pull
        // request whose loop Claude turned off (`set_pr_automation`).
        for (const pull of record.pullRequests) {
          if (!pull.reviewLoop && pull.reviewLoopPaused !== null) {
            this.records.updatePullRequest(pull.id, { reviewLoopPaused: null });
          }
        }
      }
      if (outdated.length > 0) {
        // Counted, but the loop reviews again once the turn is over.
        this.sessions.recordEvent(record.id, {
          type: 'notice',
          level: 'info',
          text: `The review loop of ${loopRoundNames(outdated)} found nothing above nits, but the session changed since the review started: the loop reviews again once the turn is over.`,
        });
      }
      for (const pull of result.done) {
        const nits = ownCount.get(pull.id) ?? 0;
        this.sessions.recordEvent(record.id, {
          type: 'notice',
          level: 'info',
          text: `The review loop of ${pull.repositoryName}#${pull.number} is satisfied after round ${pull.reviewLoopRound}: ${nits === 0 ? 'no findings' : `only ${nits === 1 ? '1 nit' : `${nits} nits`}, which Claude fixes without a further review`}. Automerge merges once the checks pass.`,
        });
        this.logger.log(
          `Review loop of ${pull.repositoryName}#${pull.number} (session ${record.id}) is satisfied after round ${pull.reviewLoopRound}`,
        );
      }
      this.sessions.publishUpdate(record.id);
      this.hooks.reviewLoopSatisfied?.(record.id);
      return {
        kind: 'round',
        result,
        others: findings.some((finding) => !counted.has(finding)),
        othersAbove: findings.some(
          (finding) => !counted.has(finding) && finding.severity !== 'nit',
        ),
      };
    }
    if (dto.trigger !== 'loop') {
      // Someone else's review that did not finish: the loop goes on.
      return null;
    }
    const failures =
      Math.max(...pulls.map((pull) => pull.reviewLoopFailures)) + 1;
    // A satisfied pull request stays so: the review did not see anything.
    const open = (pull: PullRequestRecord) => loopPhase(pull) !== 'done';
    if (outcome === 'failed' && failures < REVIEW_LOOP_MAX_FAILURES) {
      for (const pull of pulls) {
        this.records.updatePullRequest(pull.id, {
          // Once more, also on the diff the last round saw.
          ...(open(pull) ? { reviewLoopState: 'review' } : {}),
          reviewLoopFailures: failures,
        });
      }
      this.sessions.recordEvent(record.id, {
        type: 'notice',
        level: 'warning',
        text: `The review of the review loop of ${names} failed${error ? ` (${error})` : ''}; it starts once more.`,
      });
      this.sessions.publishUpdate(record.id);
      return { kind: 'retry' };
    }
    for (const pull of pulls) {
      this.records.updatePullRequest(pull.id, {
        ...(open(pull) ? { reviewLoopState: 'review' } : {}),
        reviewLoopFailures: failures,
      });
    }
    this.pauseLoop(
      this.records.get(record.id) ?? record,
      outcome === 'cancelled'
        ? 'its review was stopped'
        : `its review failed twice${error ? ` (${error})` : ''}`,
    );
    return { kind: 'paused' };
  }

  /**
   * The session diff when the session's turn is over (`null` when a turn
   * runs, also after reading the diff, or the diff cannot be read).
   */
  private async settledDiff(
    sessionId: string,
  ): Promise<SessionDiffResponse | null> {
    const settled = () => {
      const session = this.sessions.get(sessionId);
      // An ended session runs no turn either (e.g. "Review now").
      return session.status === 'finished' || this.isTurnOver(session);
    };
    if (!settled()) {
      return null;
    }
    try {
      const now = await this.diffs.sessionDiff(sessionId);
      return settled() ? now : null;
    } catch {
      return null;
    }
  }

  /**
   * Pauses the session's review loop until the owner's next message (or a
   * review that finishes), and tells the owner.
   */
  private pauseLoop(
    record: SessionRecord,
    reason: string,
    reviewNowHelps = true,
  ): void {
    const pulls = loopPullRequests(record);
    if (pulls.length === 0) {
      return;
    }
    const names = loopNames(pulls);
    for (const pull of pulls) {
      this.records.updatePullRequest(pull.id, { reviewLoopPaused: reason });
    }
    this.sessions.recordEvent(record.id, {
      type: 'notice',
      level: 'warning',
      text: `The review loop of ${names} pauses: ${reason}. Your next message lets it go on (it reviews again after that turn)${reviewNowHelps ? ', as does "Review now"' : ''}.`,
    });
    for (const pull of pulls) {
      this.notifications?.notifyAutomerge(
        record.id,
        pullRequestDto(this.records.pullRequest(pull.id) ?? pull),
        'loop',
        reason,
      );
    }
    this.logger.log(
      `Review loop of ${names} (session ${record.id}) pauses: ${reason}`,
    );
    this.sessions.publishUpdate(record.id);
    this.hooks.reviewLoopSatisfied?.(record.id);
  }

  // --- Helpers ---------------------------------------------------------------

  private requireRecord(sessionId: string): SessionRecord {
    const record = this.records.get(sessionId);
    if (!record) {
      throw new NotFoundException(`Session ${sessionId} not found`);
    }
    return record;
  }

  /** Whether the session's clones can be reviewed. */
  private reviewable(record: SessionRecord): boolean {
    return (
      record.archivedAt === null &&
      record.status !== 'preparing' &&
      record.directories.some((directory) => directory.kind === 'clone') &&
      record.directories.every(
        (directory) =>
          !isActiveDirectory(directory) || directory.state === 'ready',
      )
    );
  }

  private requireReviewable(record: SessionRecord): void {
    if (!this.reviewable(record)) {
      throw new ConflictException(
        record.directories.some((directory) => directory.kind === 'clone')
          ? 'The session cannot be reviewed now (archived, being prepared, or its clones are not all there)'
          : 'Only sessions with repositories can be reviewed',
      );
    }
  }
}
