import { AppDatePipe } from '../ui/dates';
import { Component, computed, inject, input, signal } from '@angular/core';
import {
  type AutofixTrigger,
  type PullRequestDto,
  type UpdatePullRequestAutomationRequest,
} from '@claude-remote-manager/shared-types';
import { errorMessage } from '../repositories/repositories-api';
import { SessionsApi } from './sessions-api';

export const TRIGGER_LABELS: Record<AutofixTrigger, string> = {
  ci: 'failed checks',
  review: 'review feedback',
  'ci+review': 'failed checks and review feedback',
  conflict: 'merge conflicts',
  queue: 'removal from the merge queue',
  ready: 'ready to merge',
};

/**
 * Autofix, automerge and the review loop of one open pull request: the
 * switches as one segmented bar, and below it only where things stand
 * (loop round, autofix run with Stop, what automerge waits for). Changes
 * arrive back as session updates over the WebSocket.
 */
@Component({
  selector: 'app-pull-request-automation',
  imports: [AppDatePipe],
  template: `
    @let automation = pull().automation;
    <div
      class="mt-1 grid grid-cols-3 overflow-hidden rounded-full border border-outline-variant"
      role="group"
      aria-label="Automation of the pull request"
      data-testid="pr-automation"
    >
      @for (item of switches(); track item.name) {
        <button
          type="button"
          class="flex h-8 min-w-0 cursor-pointer appearance-none items-center justify-center border-0 border-l border-solid border-outline-variant px-1.5 type-label-medium first:border-l-0 focus-visible:outline-offset-[-2px] disabled:cursor-default disabled:opacity-60"
          [class.bg-secondary-container]="item.on"
          [class.bg-transparent]="!item.on"
          [class.text-on-secondary-container]="item.on"
          [class.text-on-surface-variant]="!item.on"
          [attr.aria-pressed]="item.on"
          [disabled]="busy()"
          (click)="toggle(item.name, !item.on)"
          [attr.data-testid]="item.testId"
        >
          <span class="truncate">{{ item.label }}</span>
        </button>
      }
    </div>
    @if (
      (automation.reviewLoop.enabled && !automation.reviewLoop.paused) ||
      automation.running ||
      automation.lastRunAt
    ) {
      <div
        class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 type-body-small text-on-surface-variant"
      >
        @if (automation.reviewLoop.enabled && !automation.reviewLoop.paused) {
          @let loop = automation.reviewLoop;
          <span
            class="badge"
            [class.tone-ready]="loop.phase === 'done'"
            [class.tone-attention]="loop.phase === 'fix'"
            data-testid="review-loop-state"
            >{{ loopState() }}</span
          >
        }
        @if (automation.running) {
          <span class="badge tone-attention" data-testid="autofix-running"
            >Autofix running{{ trigger() ? ' · ' + trigger() : '' }}</span
          >
          <button
            type="button"
            class="type-label-medium text-primary hover:underline disabled:opacity-60"
            [disabled]="busy()"
            (click)="stop()"
            data-testid="autofix-stop"
          >
            Stop
          </button>
        } @else if (automation.lastRunAt) {
          <span data-testid="autofix-last-run"
            >Autofix {{ automation.lastRunAt | appDate: 'relative'
            }}{{ trigger() ? ' · ' + trigger() : '' }}</span
          >
        }
      </div>
    }
    @if (automation.reviewLoop.enabled && automation.reviewLoop.paused) {
      <p
        class="my-0.5 type-body-small text-error"
        data-testid="review-loop-paused"
      >
        Loop paused: {{ automation.reviewLoop.paused }}
      </p>
    }
    @if (automation.automerge.enabled) {
      @let automerge = automation.automerge;
      @if (automerge.held; as held) {
        <p
          class="my-0.5 type-body-small text-error"
          data-testid="automerge-held"
        >
          Automerge paused: {{ held.reason }}
        </p>
      } @else if (automerge.failure) {
        <p
          class="my-0.5 type-body-small text-error"
          data-testid="automerge-failure"
        >
          Merge refused: {{ automerge.failure }}
        </p>
      } @else if (automerge.waiting) {
        <p
          class="my-0.5 type-body-small text-on-surface-variant"
          data-testid="automerge-waiting"
        >
          Automerge waits: {{ automerge.waiting }}
        </p>
      }
    }
    @if (error(); as text) {
      <p class="my-0.5 type-body-small text-error" role="alert">{{ text }}</p>
    }
  `,
})
export class PullRequestAutomation {
  private readonly api = inject(SessionsApi);

  readonly sessionId = input.required<string>();
  readonly pull = input.required<PullRequestDto>();
  /** The session's agent in sentences ("Claude", "Codex"). */
  readonly agent = input('Claude');

  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly switches = computed(() => {
    const automation = this.pull().automation;
    return [
      {
        name: 'autofix',
        label: 'Autofix',
        on: automation.autofix,
        testId: 'autofix-toggle',
      },
      {
        name: 'automerge',
        label: 'Automerge',
        on: automation.automerge.enabled,
        testId: 'automerge-toggle',
      },
      {
        name: 'reviewLoop',
        label: 'Review loop',
        on: automation.reviewLoop.enabled,
        testId: 'review-loop-toggle',
      },
    ] as const;
  });
  protected readonly loopState = computed(() => {
    const loop = this.pull().automation.reviewLoop;
    switch (loop.phase) {
      case 'done':
        return `Loop satisfied · round ${loop.round}`;
      case 'fix':
        return `Loop round ${loop.round} · ${this.agent()} fixes`;
      default:
        return `Loop round ${loop.round + 1} · review`;
    }
  });
  protected readonly trigger = computed(() => {
    const trigger = this.pull().automation.lastTrigger;
    return trigger ? TRIGGER_LABELS[trigger] : null;
  });

  protected toggle(
    name: 'autofix' | 'automerge' | 'reviewLoop',
    on: boolean,
  ): void {
    const request: UpdatePullRequestAutomationRequest = { [name]: on };
    this.run(
      this.api.updateAutomation(this.sessionId(), this.pull().id, request),
      'The automation could not be changed.',
    );
  }

  protected stop(): void {
    this.run(
      this.api.stopAutofix(this.sessionId()),
      'The autofix run could not be stopped.',
    );
  }

  private run(
    request: ReturnType<SessionsApi['stopAutofix']>,
    fallback: string,
  ): void {
    this.busy.set(true);
    this.error.set(null);
    request.subscribe({
      next: () => this.busy.set(false),
      error: (error: unknown) => {
        this.busy.set(false);
        this.error.set(errorMessage(error, fallback));
      },
    });
  }
}
