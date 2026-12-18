import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import type {
  ChromeAccountBrowsersDto,
  ChromeBrowserDto,
  SessionChromeBrowserDto,
} from '@claude-remote-manager/shared-types';
import { AppDatePipe } from '../ui/dates';
import { AppIcon } from '../ui/icon';
import { Toasts } from '../ui/toasts';

/** A row of the panel: a browser, and whether the session uses it. */
interface BrowserRow {
  deviceId: string | null;
  name: string;
  osPlatform: string | null;
  inUse: boolean;
  /** The session's browser, missing from the account's latest list. */
  unlisted: boolean;
}

/** A device ID shortened for display: `3f9a…c21e`. */
export function shortDeviceId(deviceId: string): string {
  return deviceId.length > 12
    ? `${deviceId.slice(0, 4)}…${deviceId.slice(-4)}`
    : deviceId;
}

/** The rows: the account's latest list, the session's browser marked. */
export function browserRows(
  browsers: readonly ChromeBrowserDto[],
  inUse: SessionChromeBrowserDto | null,
): BrowserRow[] {
  // By name only when the name is unique in the list.
  const named = browsers.filter((browser) => browser.name === inUse?.name);
  const matches = (browser: ChromeBrowserDto): boolean =>
    !!inUse &&
    (inUse.deviceId !== null
      ? inUse.deviceId === browser.deviceId
      : named.length === 1 && named[0] === browser);
  const rows: BrowserRow[] = browsers.map((browser) => ({
    ...browser,
    inUse: matches(browser),
    unlisted: false,
  }));
  if (inUse && !rows.some((row) => row.inUse)) {
    rows.unshift({
      deviceId: inUse.deviceId,
      name: inUse.name,
      osPlatform: null,
      inUse: true,
      // Several of its name in the list: listed, but which one is unknown.
      unlisted: !(inUse.deviceId === null && named.length > 1),
    });
  }
  return rows;
}

/**
 * Claude in Chrome in the session details, information only: the
 * browsers connected to the session's account (the latest list any of
 * its sessions got) and the one this session uses. A device ID copies on
 * a tap.
 */
@Component({
  selector: 'app-session-chrome-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'contents' },
  imports: [AppDatePipe, AppIcon, NgTemplateOutlet],
  template: `
    <div class="flex items-center gap-2">
      <h3 class="app-section-label m-0! flex-1">Claude in Chrome</h3>
      @if (account()?.list; as list) {
        <span class="hint-text" data-testid="chrome-seen"
          >as of {{ list.seenAt | appDate: 'relative' : now() }}</span
        >
      }
    </div>
    @if (account()?.list; as list) {
      @if (rows().length > 0) {
        <ul class="m-0 list-none p-0" data-testid="chrome-browsers">
          @for (row of rows(); track row.deviceId ?? row.name) {
            <li
              class="flex items-start gap-2 py-1"
              data-testid="chrome-browser"
            >
              <app-icon name="desktop" class="mt-0.5 text-on-surface-variant" />
              <div class="min-w-0 flex-1">
                <div class="type-body-medium wrap-anywhere">
                  <span data-testid="chrome-browser-name">{{ row.name }}</span>
                  @if (row.inUse) {
                    <span
                      class="badge tone-ready ml-1.5"
                      data-testid="chrome-in-use"
                      >{{ inUseLabel() }}</span
                    >
                  }
                </div>
                <div class="type-body-small text-on-surface-variant">
                  @if (row.osPlatform) {
                    {{ row.osPlatform }} ·
                  }
                  @if (row.deviceId; as deviceId) {
                    <ng-container
                      *ngTemplateOutlet="
                        copyId;
                        context: { $implicit: deviceId }
                      "
                    />
                  }
                  @if (row.unlisted) {
                    · not in the latest list
                  }
                </div>
              </div>
            </li>
          }
        </ul>
        @if (!inUse()) {
          <p class="hint-text" data-testid="chrome-none-used">
            No browser known as used by this session yet.
          </p>
        }
      } @else {
        <p class="type-body-medium m-0" data-testid="chrome-none">
          No browser connected.
        </p>
        <p class="hint-text">
          Open Chrome with the Claude extension, signed in to the same claude.ai
          account.
        </p>
      }
    } @else {
      @if (inUse() || pairedShown()) {
        <dl class="setting-rows">
          @if (inUse(); as browser) {
            <dt>{{ inUseLabel() === 'in use' ? 'In use' : 'Used last' }}</dt>
            <dd data-testid="chrome-in-use-only">
              {{ browser.name }}
              @if (browser.deviceId; as deviceId) {
                <span class="type-body-small text-on-surface-variant">
                  ·
                  <ng-container
                    *ngTemplateOutlet="
                      copyId;
                      context: { $implicit: deviceId }
                    "
                /></span>
              }
            </dd>
          }
          @if (pairedShown(); as paired) {
            <dt>Picked last</dt>
            <dd data-testid="chrome-paired">
              {{ paired.name ?? 'Unnamed browser' }}
              <span class="type-body-small text-on-surface-variant">
                ·
                <ng-container
                  *ngTemplateOutlet="
                    copyId;
                    context: { $implicit: paired.deviceId }
                  "
              /></span>
            </dd>
          }
        </dl>
      }
      <p class="hint-text" data-testid="chrome-no-list">
        No list yet: it appears once Claude lists the connected browsers in a
        session of this account.
      </p>
    }

    <ng-template #copyId let-deviceId>
      <button
        type="button"
        class="cursor-pointer border-0 bg-transparent p-0 font-[inherit] text-inherit underline decoration-dotted underline-offset-2"
        [title]="'Copy device ID ' + deviceId"
        [attr.aria-label]="'Copy device ID ' + deviceId"
        (click)="copy(deviceId)"
        data-testid="chrome-device-id"
      >
        deviceId {{ short(deviceId) }}
      </button>
    </ng-template>
  `,
})
export class SessionChromePanel {
  private readonly toasts = inject(Toasts);

  /** What the app knows of the session's account's browsers. */
  readonly account = input.required<ChromeAccountBrowsersDto | null>();
  /** The browser the session uses, when known. */
  readonly inUse = input.required<SessionChromeBrowserDto | null>();

  protected readonly rows = computed(() =>
    browserRows(this.account()?.list?.browsers ?? [], this.inUse()),
  );
  /**
   * The browser Claude Code remembers for the account, unless it is the
   * one the session uses (shown as such).
   */
  protected readonly pairedShown = computed(() => {
    const paired = this.account()?.paired ?? null;
    const used = this.inUse();
    return paired &&
      !(
        used?.deviceId === paired.deviceId ||
        (!used?.deviceId && used?.name === paired.name)
      )
      ? paired
      : null;
  });
  /** `used last` for a browser a process before this one used. */
  protected readonly inUseLabel = computed(() =>
    this.inUse()?.current === false ? 'used last' : 'in use',
  );
  protected readonly short = shortDeviceId;
  protected readonly now = signal(Date.now());

  constructor() {
    const timer = setInterval(() => this.now.set(Date.now()), 30_000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  protected copy(deviceId: string): void {
    void navigator.clipboard?.writeText(deviceId).then(
      () => this.toasts.show({ title: 'Device ID copied' }),
      () =>
        this.toasts.show({
          title: 'The device ID could not be copied',
          kind: 'error',
        }),
    );
  }
}
