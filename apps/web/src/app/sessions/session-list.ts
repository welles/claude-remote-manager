import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
  type OnInit,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { MatButtonModule } from '@angular/material/button';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import {
  ActivatedRoute,
  Router,
  RouterLink,
  convertToParamMap,
} from '@angular/router';
import {
  canResume,
  workingDirectoryOf,
  type SessionDirectoryDto,
  type SessionDto,
} from '@claude-remote-manager/shared-types';
import { RemoteSessions } from '../remote-control/remote-sessions';
import { LimitsIndicator } from '../limits/limits-indicator';
import { NgTemplateOutlet } from '@angular/common';
import { AppDatePipe } from '../ui/dates';
import { AppIcon } from '../ui/icon';
import { AppPageBar } from '../ui/page-bar';
import {
  StatusDot,
  STATUS_KIND_CLASS,
  statusKind,
  type StatusKind,
} from '../ui/status-badge';
import { formatCost, formatTokens, needLabel, totalTokens } from './format';
import { ModelsStore, modelLabel } from './models-store';
import { EnginesStore, engineOf } from '../engines/engines-store';
import { loadSessionList, saveSessionList } from './session-list-cache';
import { directoriesInUse, directoryNames } from './session-directories';
import { DeleteSessionsDialog } from './delete-sessions-dialog';
import { SessionSearch } from './session-search';
import { SessionSocket } from './session-socket';
import { SessionsApi } from './sessions-api';

/** A part of a repository's sessions: whose turn it is. */
interface SessionStateGroup {
  key: 'ready' | 'progress';
  label: string;
  sessions: SessionDto[];
}

/** The sessions of one main repository (or of scratch directories). */
interface RepositoryGroup {
  key: string;
  label: string;
  /** A repository, or a folder (scratch directories, plain directories). */
  icon: 'repo' | 'folder';
  count: number;
  states: SessionStateGroup[];
}

const SCRATCH = 'Scratch';

/**
 * In progress: Claude goes on by itself (preparing, on a turn, on
 * background tasks, CI or the usage limit). All others wait for the user
 * (needs you, ready, failed, finished) and count as ready.
 */
function inProgress(session: SessionDto): boolean {
  return statusKind(session) === 'running';
}

/** What names a directory: its repository, `Scratch`, else its folder. */
function directoryLabel(directory: SessionDirectoryDto): string {
  if (directory.kind === 'scratch') {
    return SCRATCH;
  }
  return (
    directory.repository?.fullName ??
    directory.path.split('/').filter(Boolean).pop() ??
    directory.path
  );
}

/**
 * Start page: the sessions, grouped by their main repository (the group
 * with the newest change first), in it those waiting for the user ("Ready")
 * above those in progress, each newest change first; with search, and a
 * link to the archive at the end. "New session" leads to `/new`. Query
 * parameters: `archived` shows the archive; `new` and `share` (older
 * shortcuts and share targets) go on to `/new`.
 * Without a connection it shows the last known list, marked as stale.
 */
@Component({
  selector: 'app-session-list',
  host: {
    '[class]':
      "pane() ? 'flex flex-col gap-2 px-3 pb-4 [--app-gutter:12px]' : 'app-page gap-2 [--app-page-max:1320px] max-sm:pb-22'",
  },
  imports: [
    AppDatePipe,
    AppIcon,
    AppPageBar,
    DeleteSessionsDialog,
    LimitsIndicator,
    MatButtonModule,
    MatProgressBarModule,
    NgTemplateOutlet,
    RemoteSessions,
    RouterLink,
    SessionSearch,
    StatusDot,
  ],
  templateUrl: './session-list.html',
})
export class SessionList implements OnInit {
  private readonly api = inject(SessionsApi);
  private readonly socket = inject(SessionSocket);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly destroyRef = inject(DestroyRef);

  /** Beside an open session on wide screens: compact, no app bar. */
  readonly pane = input(false);
  /** The session open beside the pane (marked in the list). */
  readonly activeId = input<string | null>(null);

  protected readonly needLabel = needLabel;
  protected readonly statusKind = statusKind;
  protected readonly kindClass = STATUS_KIND_CLASS;
  protected readonly formatCost = formatCost;
  protected readonly formatTokens = formatTokens;
  protected readonly totalTokens = totalTokens;
  private readonly modelsStore = inject(ModelsStore);
  private readonly enginesStore = inject(EnginesStore);

  /** Ticks for the relative times. */
  protected readonly now = signal(Date.now());
  protected readonly loading = signal(true);
  protected readonly loadError = signal<string | null>(null);
  /** When the list shown was loaded, if it is the stored one (offline). */
  protected readonly staleSince = signal<string | null>(null);
  /** The archive is shown instead of the current sessions. */
  protected readonly archived = signal(false);
  /** A search query is entered: its results replace the list. */
  protected readonly searching = signal(false);
  protected readonly resumable = canResume;
  private readonly sessionMap = signal(new Map<string, SessionDto>());
  protected readonly sessions = computed(() =>
    [...this.sessionMap().values()].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    ),
  );
  /** Archived sessions are being selected (to delete them). */
  protected readonly selecting = signal(false);
  private readonly selection = signal<ReadonlySet<string>>(new Set());
  /** The selected sessions that are still in the list. */
  protected readonly selected = computed(() =>
    this.sessions().filter((session) => this.selection().has(session.id)),
  );
  /** Groups are h2 on the page, h3 below "Archived sessions" or the pane's h2. */
  protected readonly headingLevel = computed(() =>
    this.pane() || this.archived() ? 3 : 2,
  );
  /**
   * By main repository, the group with the newest change first; in each,
   * ready above in progress, each newest change first (as `sessions`).
   */
  protected readonly groups = computed<RepositoryGroup[]>(() => {
    const groups = new Map<string, RepositoryGroup>();
    for (const session of this.sessions()) {
      const main = workingDirectoryOf(session);
      const label = main ? directoryLabel(main) : SCRATCH;
      // Keyed by what it is, not its label (two folders may share a name).
      const key =
        !main || main.kind === 'scratch'
          ? 'scratch'
          : main.repository
            ? `repo:${main.repository.id}`
            : `path:${main.path}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          key,
          label,
          icon: main?.repository ? 'repo' : 'folder',
          count: 0,
          states: [
            { key: 'ready', label: 'Ready', sessions: [] },
            { key: 'progress', label: 'In progress', sessions: [] },
          ],
        };
        groups.set(key, group);
      }
      group.count++;
      group.states[inProgress(session) ? 1 : 0].sessions.push(session);
    }
    // The archive has no session in progress (archived ones are done).
    // Sessions come newest first, so the groups are in order of their newest.
    return [...groups.values()].map((group) => ({
      ...group,
      states: group.states.filter((state) => state.sessions.length > 0),
    }));
  });

  constructor() {
    // The models of every engine in the list, for their labels.
    effect(() => {
      const engines = new Set(this.sessions().map(engineOf));
      untracked(() => {
        for (const engine of engines) {
          this.modelsStore.load(engine);
        }
      });
    });
    // The list as last loaded, for starts without a connection.
    effect(() => {
      const sessions = this.sessions();
      if (
        !this.loading() &&
        this.staleSince() === null &&
        !this.loadError() &&
        !this.archived()
      ) {
        saveSessionList(sessions);
      }
    });
  }

  ngOnInit(): void {
    const params = this.pane()
      ? convertToParamMap({})
      : this.route.snapshot.queryParamMap;
    // Older shortcuts and share redirects: starting a session is a page.
    if (params.has('new') || params.has('share')) {
      const share = params.get('share');
      void this.router.navigate(['/new'], {
        queryParams: share ? { share } : {},
        replaceUrl: true,
      });
      return;
    }
    this.archived.set(params.has('archived'));
    // The URL leads (the tab "Sessions" or Back leave the archive while the
    // list stays the same component); beside a session the pane decides.
    if (!this.pane()) {
      this.route.queryParamMap
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe((query) => this.switchTo(query.has('archived')));
    }
    this.modelsStore.load();
    this.enginesStore.load();
    const timer = setInterval(() => this.now.set(Date.now()), 30_000);
    this.destroyRef.onDestroy(() => clearInterval(timer));
    this.socket.connect();
    this.socket.messages$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((message) => {
        if (message.type === 'session.updated') {
          if ((message.session.archivedAt !== null) === this.archived()) {
            this.upsert(message.session);
          } else {
            this.drop(message.session.id);
          }
        } else if (message.type === 'session.deleted') {
          this.drop(message.sessionId);
        }
      });
    // Connected (again): updates while the connection was not open, or
    // the real list after showing the stored one, come with a fresh list.
    this.socket.connectedChanges$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((open) => {
        if (open) {
          this.load();
        }
      });
    this.load();
  }

  /**
   * The session's model in its engine's terms, with the engine's name
   * when the UI names engines ("Codex · GPT-5").
   */
  protected modelText(session: SessionDto): string {
    const engine = engineOf(session);
    const model = modelLabel(this.modelsStore.models(engine), session.model);
    return this.enginesStore.showEngine(engine)
      ? `${this.enginesStore.engine(engine).label} · ${model}`
      : model;
  }

  protected load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    const archived = this.archived();
    // What frames change while the list loads: newer than the list.
    const touched = new Map<string, SessionDto | null>();
    this.inFlight.add(touched);
    const sequence = ++this.loadsStarted;
    this.api.list(archived).subscribe({
      next: ({ sessions }) => {
        this.inFlight.delete(touched);
        if (archived !== this.archived() || sequence < this.loadApplied) {
          return; // switched meanwhile, or a newer list is shown already
        }
        this.loadApplied = sequence;
        this.listShown = true;
        // Frames during the load are newer than the list.
        const map = new Map(sessions.map((session) => [session.id, session]));
        for (const [id, session] of touched) {
          if (session) {
            map.set(id, session);
          } else {
            map.delete(id);
          }
        }
        this.staleSince.set(null);
        this.sessionMap.set(map);
        this.loading.set(false);
        this.now.set(Date.now());
      },
      error: () => {
        this.inFlight.delete(touched);
        if (archived !== this.archived() || sequence < this.loadApplied) {
          return;
        }
        if (this.listShown) {
          // A reload (e.g. after a reconnect) failed: the list shown stays.
          this.loading.set(false);
          return;
        }
        if (archived) {
          this.loadError.set('The archived sessions could not be loaded.');
          this.loading.set(false);
          return;
        }
        const cached = loadSessionList();
        if (cached && this.sessionMap().size === 0) {
          this.sessionMap.set(
            new Map(cached.sessions.map((session) => [session.id, session])),
          );
          this.staleSince.set(cached.savedAt);
        } else if (!cached) {
          this.loadError.set('The sessions could not be loaded.');
        }
        this.loading.set(false);
      },
    });
  }

  /** Loads started, and the newest whose list is shown. */
  private loadsStarted = 0;
  private loadApplied = 0;
  /** A loaded list (current or archived) is shown (not the stored one). */
  private listShown = false;
  /** Per load in flight: sessions frames changed (`null`: deleted). */
  private readonly inFlight = new Set<Map<string, SessionDto | null>>();

  /** Shows the archive or the current sessions (through the URL on the page). */
  protected showArchive(archived: boolean): void {
    if (this.pane()) {
      this.switchTo(archived);
    } else {
      void this.router.navigate([], {
        queryParams: archived ? { archived: 1 } : {},
        replaceUrl: true,
      });
    }
  }

  /** Starts or ends selecting, with nothing selected. */
  protected select(selecting: boolean): void {
    this.selecting.set(selecting);
    this.selection.set(new Set());
  }

  protected isSelected(session: SessionDto): boolean {
    return this.selection().has(session.id);
  }

  protected toggle(session: SessionDto): void {
    this.selection.update((selection) => {
      const next = new Set(selection);
      if (!next.delete(session.id)) {
        next.add(session.id);
      }
      return next;
    });
  }

  /** Selects all sessions, or none if all are. */
  protected toggleAll(): void {
    const all = this.selected().length === this.sessions().length;
    this.selection.set(
      new Set(all ? [] : this.sessions().map((session) => session.id)),
    );
  }

  private switchTo(archived: boolean): void {
    if (archived === this.archived()) {
      return;
    }
    this.select(false);
    this.archived.set(archived);
    // Loads still running are for the other list: their lists and frames
    // do not count.
    this.inFlight.clear();
    this.loadApplied = this.loadsStarted;
    this.listShown = false;
    this.sessionMap.set(new Map());
    this.load();
  }

  protected drop(id: string): void {
    for (const touched of this.inFlight) {
      touched.set(id, null);
    }
    if (this.sessionMap().has(id)) {
      this.sessionMap.update((map) => {
        const next = new Map(map);
        next.delete(id);
        return next;
      });
    }
  }

  /**
   * The session's further repositories besides the main one (which names
   * its group), e.g. `+ acme/lib`; further clones of the main one
   * (add_branch) are counted, `+ 2 clones`; empty for a single one.
   */
  protected extraLabel(session: SessionDto): string {
    const main = workingDirectoryOf(session);
    const inUse = directoriesInUse(session.directories);
    const others = inUse.filter((directory) => directory !== main);
    const clonesOfMain = others.filter(
      (directory) =>
        main?.repository && directory.repository?.id === main.repository.id,
    ).length;
    // With the working directory's clone removed, one of the others is the
    // repository's clone in use, not a further one.
    const siblings =
      main && !inUse.includes(main)
        ? Math.max(0, clonesOfMain - 1)
        : clonesOfMain;
    const labels = [
      ...(siblings > 0
        ? [siblings === 1 ? '1 clone' : `${siblings} clones`]
        : []),
      ...directoryNames(
        others.filter(
          (directory) =>
            !main?.repository ||
            directory.repository?.id !== main.repository.id,
        ),
        directoryLabel,
      ),
    ];
    return labels.length > 0 ? `+ ${labels.join(' + ')}` : '';
  }

  /**
   * Kinds whose state is a coloured tag (Claude would not go on without the
   * user); the others, running ones included, are plain text.
   */
  protected tagged(kind: StatusKind): boolean {
    return kind === 'attention' || kind === 'idle' || kind === 'failed';
  }

  private upsert(session: SessionDto): void {
    for (const touched of this.inFlight) {
      touched.set(session.id, session);
    }
    this.sessionMap.update((map) => new Map(map).set(session.id, session));
  }
}
