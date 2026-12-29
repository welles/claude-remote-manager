import {
  Component,
  DestroyRef,
  afterRenderEffect,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
  type OnInit,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { MatButtonModule } from '@angular/material/button';
import { ActivatedRoute } from '@angular/router';
import type {
  RemoteConnection,
  RemoteSessionDto,
  ServerMessage,
  SessionEvent,
} from '@claude-remote-manager/shared-types';
import { errorMessage } from '../repositories/repositories-api';
import {
  applyEvent,
  buildConversation,
  type ConversationItem,
} from '../sessions/conversation';
import { formatTokens } from '../sessions/format';
import {
  MessageComposer,
  type ComposedMessage,
} from '../sessions/message-composer';
import { groupPreparation } from '../sessions/preparation';
import { readableModelName } from '../sessions/models-store';
import { SessionConversation } from '../sessions/session-conversation';
import { SessionDrafts } from '../sessions/session-drafts';
import { SessionList } from '../sessions/session-list';
import { SessionSocket } from '../sessions/session-socket';
import { newId } from '../sessions/sessions-api';
import { AppBanner } from '../ui/banner';
import { AppIcon } from '../ui/icon';
import { WIDE_LIST, mediaQuery } from '../ui/media';
import { AppPageBar } from '../ui/page-bar';
import { PaneResizer, PaneWidth } from '../ui/pane-resizer';
import { STATUS_KIND_CLASS } from '../ui/status-badge';
import { RemoteControlApi } from './remote-control-api';
import { REMOTE_STATE_KIND, REMOTE_STATE_LABEL } from './remote-session-state';

/**
 * A Claude Code session running elsewhere, over Remote Control: its
 * conversation, live, and an input for messages. Approvals are shown but
 * answered on its machine or in the Claude app.
 */
@Component({
  selector: 'app-remote-session-view',
  imports: [
    AppBanner,
    AppIcon,
    AppPageBar,
    PaneResizer,
    MatButtonModule,
    MessageComposer,
    SessionConversation,
    SessionList,
  ],
  templateUrl: './remote-session-view.html',
})
export class RemoteSessionView implements OnInit {
  private readonly api = inject(RemoteControlApi);
  private readonly socket = inject(SessionSocket);
  private readonly route = inject(ActivatedRoute);
  private readonly drafts = inject(SessionDrafts);
  private readonly destroyRef = inject(DestroyRef);
  private readonly composer = viewChild(MessageComposer);

  protected readonly kind = REMOTE_STATE_KIND;
  protected readonly label = REMOTE_STATE_LABEL;
  protected readonly kindClass = STATUS_KIND_CLASS;
  protected readonly formatTokens = formatTokens;
  protected readonly readableModelName = readableModelName;
  protected readonly wideList = mediaQuery(WIDE_LIST);
  /** Shared with the view of the app's own sessions. */
  protected readonly listWidth = new PaneWidth('crm.paneWidth.list', {
    min: 240,
    max: 560,
    initial: 320,
    windowShare: 0.3,
  });

  protected readonly connected = this.socket.connected;
  protected readonly accountId = signal('');
  protected readonly sessionId = signal('');
  protected readonly session = signal<RemoteSessionDto | null>(null);
  protected readonly connection = signal<RemoteConnection>('reconnecting');
  /** The history is there. */
  protected readonly loaded = signal(false);
  /** Why the session cannot be shown or followed. */
  protected readonly failure = signal<string | null>(null);
  protected readonly before = signal<string | null>(null);
  protected readonly loadingOlder = signal(false);
  protected readonly sending = signal(false);
  protected readonly sendError = signal<string | null>(null);
  protected readonly draft = signal('');
  protected readonly suggestion = signal<string | null>(null);
  private readonly conversation = signal<ConversationItem[]>([]);
  protected readonly items = computed(() =>
    groupPreparation(this.conversation()),
  );
  protected readonly subtitle = computed(() => {
    const session = this.session();
    return session?.repository
      ? [session.repository, session.branch].filter(Boolean).join(' · ')
      : null;
  });

  /** All events shown except text while it is written, oldest first. */
  private events: SessionEvent[] = [];
  /** The `remote.subscribe` frame waiting for its answer. */
  private request: string | null = null;
  private stickToBottom = true;
  /**
   * The message last tried: it may have arrived although sending it failed
   * (e.g. a lost answer), so trying again keeps its ID.
   */
  private attempt: { sessionId: string; id: string; text: string } | null =
    null;

  constructor() {
    effect(() => {
      const id = this.sessionId();
      const text = this.draft();
      if (id) {
        untracked(() => this.drafts.set(id, text));
      }
    });
    afterRenderEffect(() => {
      this.items();
      if (this.stickToBottom) {
        window.scrollTo({ top: document.documentElement.scrollHeight });
      }
    });
    const onScroll = () => {
      this.stickToBottom =
        window.innerHeight + window.scrollY >=
        document.documentElement.scrollHeight - 80;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    this.destroyRef.onDestroy(() => {
      window.removeEventListener('scroll', onScroll);
      this.unsubscribe();
    });
  }

  ngOnInit(): void {
    this.socket.connect();
    this.socket.messages$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((message) => this.handle(message));
    // The server forgot the subscription with the old connection.
    this.socket.connectedChanges$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((open) => {
        if (open) {
          this.subscribe();
        }
      });
    this.route.paramMap
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((params) => {
        this.unsubscribe();
        const id = params.get('id') ?? '';
        this.draft.set(this.drafts.get(id));
        this.accountId.set(params.get('accountId') ?? '');
        this.sessionId.set(id);
        this.session.set(null);
        this.loaded.set(false);
        this.before.set(null);
        this.loadingOlder.set(false);
        this.sending.set(false);
        this.sendError.set(null);
        this.suggestion.set(null);
        this.events = [];
        this.conversation.set([]);
        this.stickToBottom = true;
        this.subscribe();
      });
  }

  /** Asks for the history and the live events (sent once connected). */
  protected subscribe(): void {
    this.failure.set(null);
    this.request = newId();
    this.socket.send({
      type: 'remote.subscribe',
      accountId: this.accountId(),
      sessionId: this.sessionId(),
      requestId: this.request,
    });
  }

  private unsubscribe(): void {
    if (this.sessionId()) {
      this.socket.send({
        type: 'remote.unsubscribe',
        accountId: this.accountId(),
        sessionId: this.sessionId(),
      });
    }
  }

  private handle(message: ServerMessage): void {
    if (message.type === 'error') {
      if (message.requestId !== null && message.requestId === this.request) {
        this.request = null;
        this.failure.set(message.message);
      }
      return;
    }
    if (
      (message.type !== 'remote.history' &&
        message.type !== 'remote.event' &&
        message.type !== 'remote.state') ||
      message.sessionId !== this.sessionId() ||
      message.accountId !== this.accountId()
    ) {
      return;
    }
    switch (message.type) {
      case 'remote.history': {
        // After a reconnect the older pages already shown stay, if the
        // new history joins them.
        const first = message.events[0]?.seq ?? Infinity;
        const joins = (this.events.at(-1)?.seq ?? -1) >= first;
        const older = joins
          ? this.events.filter((event) => event.seq < first)
          : [];
        this.events = [...older, ...message.events];
        if (older.length === 0) {
          this.before.set(message.before);
        }
        this.conversation.set(buildConversation(this.events));
        this.session.set(message.session);
        this.connection.set(message.connection);
        this.suggestion.set(suggestionOf(this.events));
        this.loaded.set(true);
        return;
      }
      case 'remote.event': {
        const { event } = message;
        if (event.type !== 'assistant.delta') {
          if (event.seq <= (this.events.at(-1)?.seq ?? -1)) {
            return; // known already
          }
          this.events.push(event);
        }
        if (event.type === 'prompt.suggestion') {
          this.suggestion.set(event.text);
        } else if (event.type === 'user.message') {
          this.suggestion.set(null);
        }
        this.conversation.update((items) => applyEvent(items, event));
        return;
      }
      case 'remote.state':
        this.session.set(message.session);
        this.connection.set(message.connection);
        if (message.connection === 'ended') {
          this.failure.set(message.message ?? 'The connection has ended.');
        }
        return;
    }
  }

  protected loadOlder(): void {
    const before = this.before();
    const id = this.sessionId();
    if (!before || this.loadingOlder()) {
      return;
    }
    this.loadingOlder.set(true);
    this.sendError.set(null);
    this.api
      .eventsBefore(this.accountId(), id, before)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (page) => {
          if (id !== this.sessionId()) {
            return;
          }
          this.loadingOlder.set(false);
          if (before !== this.before()) {
            return; // another history came meanwhile
          }
          this.before.set(page.before);
          this.events = [...page.events, ...this.events];
          // Text being written is not among the events: it stays.
          const writing = this.conversation().filter(
            (item) => item.kind === 'assistant' && item.streaming,
          );
          this.keepPlace(() =>
            this.conversation.set([
              ...buildConversation(this.events),
              ...writing,
            ]),
          );
        },
        error: (error: unknown) => {
          if (id === this.sessionId()) {
            this.loadingOlder.set(false);
            this.sendError.set(
              errorMessage(error, 'The earlier messages could not be loaded.'),
            );
          }
        },
      });
  }

  /** What is on the screen stays there although content comes above it. */
  private keepPlace(change: () => void): void {
    const root = document.documentElement;
    const fromEnd = root.scrollHeight - window.scrollY;
    this.stickToBottom = false;
    change();
    requestAnimationFrame(() =>
      window.scrollTo({ top: root.scrollHeight - fromEnd }),
    );
  }

  protected send(message: ComposedMessage): void {
    const id = this.sessionId();
    if (this.attempt?.sessionId !== id || this.attempt.text !== message.text) {
      this.attempt = { sessionId: id, id: newId(), text: message.text };
    }
    const attempt = this.attempt;
    this.sending.set(true);
    this.sendError.set(null);
    this.stickToBottom = true;
    this.api
      .send(this.accountId(), id, { id: attempt.id, text: message.text })
      .subscribe({
        next: () => {
          // Also when the view is gone by now, and with it what keeps the
          // draft: else the sent text would be back in the input later.
          this.drafts.set(id, '');
          if (this.attempt === attempt) {
            this.attempt = null;
          }
          if (id === this.sessionId()) {
            this.sending.set(false);
            this.composer()?.clear();
          }
        },
        error: (error: unknown) => {
          if (id === this.sessionId()) {
            this.sending.set(false);
            this.sendError.set(
              errorMessage(error, 'The message could not be sent.'),
            );
          }
        },
      });
  }
}

/** The suggested next message, if nothing was sent since. */
function suggestionOf(events: SessionEvent[]): string | null {
  const last = events.findLast(
    (event) =>
      event.type === 'prompt.suggestion' || event.type === 'user.message',
  );
  return last?.type === 'prompt.suggestion' ? last.text : null;
}
