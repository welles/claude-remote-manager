import {
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
  type OnInit,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import {
  ACCOUNT_PROVIDER_LABELS,
  type AccountProvider,
} from '@claude-remote-manager/shared-types';
import { AppDialog } from '../ui/dialog';
import { Meter } from '../ui/meter';
import { isStale, limitViews, type LimitView } from './limit-format';
import { LimitWindows } from './limit-windows';
import { AccountsStore } from '../accounts/accounts-store';
import { EnginesStore } from '../engines/engines-store';
import { LimitsStore } from './limits-store';

/** One account's pill. */
interface Headline {
  accountId: string;
  /** The account's name; `null` for the pill shown until they are known. */
  name: string | null;
  /** The window on the button: 5 hours (or the first one). */
  view: LimitView | null;
  stale: boolean;
  label: string;
}

/**
 * The plan limits in the app bar of the start and new-session pages: one
 * pill per account that is not logged out, named, for each provider whose
 * engine the server has
 * (grouped by provider in the engines' order, then in the accounts'
 * order), with its 5-hour window as a small meter, neutral until 75 %,
 * then outlined in the error colour, filled when exhausted (amber stays
 * reserved for sessions that need the user). The pills are as high as the
 * filled button next to them and scroll sideways when they would squeeze
 * out the page title. All windows of every account with their reset
 * times in a dialog.
 */
@Component({
  selector: 'app-limits-indicator',
  imports: [AppDialog, LimitWindows, MatButtonModule, Meter],
  // The pills scroll sideways where they would squeeze out the title
  // (room for it and, from 600 px on, the New session button, or what a
  // page sets in `--app-limits-room` and `--app-limits-room-sm`; the rail
  // from 840 px; at most the page's width). The padding keeps the focus
  // ring inside the scroll box.
  host: {
    class:
      '-my-1 flex min-w-0 items-center gap-1.5 overflow-x-auto p-1 [scrollbar-width:none] max-w-[calc(100vw-var(--app-limits-room,9rem))] sm:max-w-[calc(100vw-var(--app-limits-room-sm,22rem))] md:max-w-[calc(min(100vw-var(--app-rail-width),var(--app-page-max,960px))-var(--app-limits-room-sm,22rem))]',
  },
  template: `
    @for (entry of headlines(); track entry.accountId) {
      @let view = entry.view;
      <button
        type="button"
        class="chip h-10!"
        [class]="
          view?.level === 'exhausted'
            ? 'tone-error'
            : view?.level === 'high'
              ? 'tone-error-line'
              : ''
        "
        (click)="details.open()"
        [attr.aria-label]="entry.label"
        data-testid="limits"
      >
        @if (entry.name) {
          <span class="max-w-40 truncate font-medium">{{ entry.name }}</span>
        }
        @if (view) {
          <app-meter
            inline
            [value]="view.percent"
            [high]="view.level !== 'normal'"
          />
          <span
            [class.opacity-70]="entry.stale"
            [class.line-through]="view.resetPassed"
            >{{ view.short }} {{ view.percentText }}</span
          >
        } @else {
          Limits ?
        }
      </button>
    }
    <app-dialog #details heading="Plan limits">
      @let list = accounts();
      @if (list.length > 1) {
        <div class="flex flex-col gap-5">
          @for (account of list; track account.id) {
            <section class="flex flex-col gap-2" data-testid="limits-account">
              <h3 class="type-title-small m-0">
                {{ account.name }}
                @if (severalProviders()) {
                  <span class="badge">{{
                    providerLabels[account.provider]
                  }}</span>
                }
                @if (account.isDefault) {
                  <span class="badge">default</span>
                }
              </h3>
              <app-limit-windows [accountId]="account.id" />
            </section>
          }
        </div>
      } @else {
        <app-limit-windows />
      }
      <div dialog-actions>
        <button
          matButton
          type="button"
          (click)="refresh()"
          data-testid="limits-refresh"
        >
          Refresh
        </button>
      </div>
    </app-dialog>
  `,
})
export class LimitsIndicator implements OnInit {
  private readonly store = inject(LimitsStore);
  private readonly accountsStore = inject(AccountsStore);
  private readonly enginesStore = inject(EnginesStore);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly providerLabels = ACCOUNT_PROVIDER_LABELS;
  protected readonly now = signal(Date.now());
  protected readonly accounts = computed(
    () => this.accountsStore.accounts() ?? [],
  );
  /**
   * The providers shown: those of the server's engines that have accounts
   * (Claude alone until the accounts are known).
   */
  private readonly providers = computed<AccountProvider[]>(() => {
    const shown = this.enginesStore
      .providers()
      .filter((provider) => this.accountsStore.ofProvider(provider).length);
    return shown.length > 0 ? shown : ['claude'];
  });
  /** The dialog names the provider when it lists several. */
  protected readonly severalProviders = computed(
    () => new Set(this.accounts().map((account) => account.provider)).size > 1,
  );
  protected readonly headlines = computed<Headline[]>(() => {
    const now = this.now();
    const accounts = this.providers().flatMap((provider) =>
      this.accountsStore
        .ofProvider(provider)
        // `null` is not checked yet: only known logouts are left out.
        .filter((account) => account.loggedIn !== false),
    );
    // Until the accounts are known: the default Claude account, unnamed.
    const entries =
      this.accountsStore.accounts() === null
        ? [{ id: this.accountsStore.defaultId(), name: null }]
        : accounts.map((account) => ({ id: account.id, name: account.name }));
    return entries.map(({ id, name }) => {
      const limits = this.store.limits(id);
      const view = limits ? (limitViews(limits, now)[0] ?? null) : null;
      const prefix = name ? `${name} plan limits` : 'Plan limits';
      return {
        accountId: id,
        name,
        view,
        stale: limits !== null && isStale(limits, now),
        label: view
          ? `${prefix}: ${view.label} ${view.percentText}, ${view.resetText}`
          : prefix,
      };
    });
  });

  ngOnInit(): void {
    this.store.start();
    this.accountsStore.start();
    this.enginesStore.load();
    const timer = setInterval(() => this.now.set(Date.now()), 30_000);
    this.destroyRef.onDestroy(() => clearInterval(timer));
  }

  protected refresh(): void {
    this.store.load();
  }
}
