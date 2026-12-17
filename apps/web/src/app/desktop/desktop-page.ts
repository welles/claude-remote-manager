import {
  Component,
  DestroyRef,
  ElementRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatProgressBarModule } from '@angular/material/progress-bar';
import { firstValueFrom } from 'rxjs';
import {
  DESKTOP_VNC_PATH,
  type DesktopStatusDto,
  type DesktopWindowDto,
} from '@claude-remote-manager/shared-types';
import { errorMessage } from '../repositories/repositories-api';
import { AppIcon } from '../ui/icon';
import { AppPageBar } from '../ui/page-bar';
import { DesktopApi } from './desktop-api';
import { KEYSYMS, keysymOf, type KeyName } from './keysyms';
import type RFB from '@novnc/novnc';
import { DESKTOP_SOCKET_FACTORY, NOVNC_LOADER } from './novnc-loader';

/** Close code of the server when the desktop cannot be shown. */
const UNAVAILABLE_CLOSE_CODE = 4409;

type Connection =
  | { state: 'idle' }
  | { state: 'connecting' }
  | { state: 'connected' }
  | { state: 'disconnected'; reason: string };

/** Key buttons for touch keyboards, which lack them. */
const KEY_BUTTONS: { key: KeyName; label: string }[] = [
  { key: 'Return', label: 'Enter' },
  { key: 'Tab', label: 'Tab' },
  { key: 'Escape', label: 'Esc' },
  { key: 'BackSpace', label: '⌫' },
  { key: 'Left', label: '←' },
  { key: 'Up', label: '↑' },
  { key: 'Down', label: '↓' },
  { key: 'Right', label: '→' },
];

/**
 * The machine's desktop over VNC (noVNC, loaded with the page), fitted
 * to the page or at its own size to pan, with a window list to bring a
 * window to the front and, for phones, a field whose text is typed on
 * the desktop. Lazy-loaded.
 */
@Component({
  selector: 'app-desktop-page',
  host: {
    class:
      'app-page gap-2 pb-2! [--app-page-max:none] h-[calc(100dvh-var(--app-top-inset,0px))] max-md:h-[calc(100dvh-var(--app-top-inset,0px)-var(--app-nav-height)-env(safe-area-inset-bottom))]',
  },
  imports: [
    AppIcon,
    AppPageBar,
    FormsModule,
    MatButtonModule,
    MatProgressBarModule,
  ],
  template: `
    <app-page-bar heading="Desktop" [subtitle]="status()?.display ?? null">
      @if (status()?.available) {
        <button
          class="icon-btn"
          type="button"
          [attr.aria-pressed]="fit()"
          [attr.aria-label]="fit() ? 'Show at full size' : 'Fit to the page'"
          [title]="fit() ? 'Show at full size' : 'Fit to the page'"
          (click)="fit.set(!fit())"
          data-testid="desktop-fit"
        >
          <app-icon [name]="fit() ? 'plus' : 'fit-screen'" />
        </button>
        <button
          class="icon-btn"
          type="button"
          [attr.aria-pressed]="showKeyboard()"
          aria-label="Keyboard"
          title="Keyboard"
          (click)="showKeyboard.set(!showKeyboard())"
          data-testid="desktop-keyboard"
        >
          <app-icon name="keyboard" />
        </button>
        <button
          class="icon-btn"
          type="button"
          [attr.aria-pressed]="showWindows()"
          aria-label="Windows"
          title="Windows"
          (click)="toggleWindows()"
          data-testid="desktop-windows"
        >
          <app-icon name="windows" />
        </button>
      }
      <button
        class="icon-btn"
        type="button"
        aria-label="Reconnect"
        title="Reconnect"
        (click)="reconnect()"
        data-testid="desktop-reconnect"
      >
        <app-icon name="refresh" />
      </button>
    </app-page-bar>
    @if (loading()) {
      <mat-progress-bar mode="indeterminate" />
    }
    @if (error(); as text) {
      <p class="m-0 text-error" role="alert">{{ text }}</p>
    }
    @if (status(); as status) {
      @if (!status.configured) {
        <p class="m-0 text-on-surface-variant" data-testid="desktop-off">
          This server has no desktop configured.
        </p>
      } @else if (!status.available) {
        <p
          class="m-0 text-on-surface-variant"
          data-testid="desktop-unavailable"
        >
          {{ status.reason }}
        </p>
      } @else {
        @if (status.chrome && !status.chrome.running) {
          <p
            class="m-0 flex flex-wrap items-center gap-2 text-on-surface-variant"
            data-testid="desktop-chrome"
          >
            Chrome is not running; sessions start it when they need it.
            <button
              matButton
              type="button"
              [disabled]="busy()"
              (click)="startChrome()"
            >
              Start Chrome
            </button>
          </p>
        }
        @if (connection(); as connection) {
          @if (connection.state === 'disconnected') {
            <p class="m-0 flex flex-wrap items-center gap-2" role="status">
              {{ connection.reason }}
              <button matButton type="button" (click)="reconnect()">
                Reconnect
              </button>
            </p>
          }
        }
      }
    }
    <div class="relative flex min-h-0 flex-1 gap-2">
      <div
        #screen
        class="min-h-0 min-w-0 flex-1 overflow-hidden rounded-md bg-black"
        [class.hidden]="!status()?.available"
        data-testid="desktop-screen"
      ></div>
      @if (showWindows() && status()?.available) {
        <aside
          class="flex w-72 flex-col gap-1 overflow-auto rounded-md border border-outline-variant bg-surface-container-low p-2 max-md:absolute max-md:inset-0 max-md:w-auto"
          aria-label="Windows"
          data-testid="desktop-window-list"
        >
          <div class="flex items-center justify-between">
            <h2 class="app-section-label m-0">Windows</h2>
            <button
              class="icon-btn"
              type="button"
              aria-label="Close the window list"
              (click)="showWindows.set(false)"
            >
              <app-icon name="close" />
            </button>
          </div>
          @for (window of windows(); track window.id) {
            <button
              class="flex flex-col items-start rounded-sm px-2 py-1.5 text-left hover:bg-surface-container-highest"
              type="button"
              [disabled]="busy()"
              (click)="activate(window)"
              data-testid="desktop-window"
            >
              <span class="w-full truncate">{{
                window.title || '(untitled)'
              }}</span>
              <span
                class="w-full truncate type-body-small text-on-surface-variant"
                >{{ program(window) }}</span
              >
            </button>
          } @empty {
            <p class="m-0 text-on-surface-variant">No windows.</p>
          }
        </aside>
      }
    </div>
    @if (showKeyboard() && status()?.available) {
      <form
        class="flex flex-col gap-1"
        (submit)="$event.preventDefault(); typeText()"
        data-testid="desktop-type"
      >
        <div class="flex gap-2">
          <input
            class="min-w-0 flex-1 rounded-sm border border-outline-variant bg-surface px-2 py-1.5 text-on-surface"
            name="text"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            placeholder="Text to type on the desktop"
            aria-label="Text to type on the desktop"
            [(ngModel)]="text"
          />
          <button matButton="tonal" type="submit" [disabled]="!text()">
            Type
          </button>
        </div>
        <div class="flex flex-wrap gap-1">
          @for (button of keyButtons; track button.key) {
            <button
              matButton="outlined"
              type="button"
              class="min-w-0! px-3!"
              (click)="sendKey(button.key)"
            >
              {{ button.label }}
            </button>
          }
        </div>
      </form>
    }
  `,
})
export class DesktopPage {
  private readonly api = inject(DesktopApi);
  private readonly loadRfb = inject(NOVNC_LOADER);
  private readonly openSocket = inject(DESKTOP_SOCKET_FACTORY);
  private readonly screen = viewChild<ElementRef<HTMLElement>>('screen');
  protected readonly status = signal<DesktopStatusDto | null>(null);
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  protected readonly busy = signal(false);
  protected readonly connection = signal<Connection>({ state: 'idle' });
  /** Fit the desktop to the page; else full size, panned by dragging. */
  protected readonly fit = signal(true);
  protected readonly showWindows = signal(false);
  protected readonly showKeyboard = signal(false);
  protected readonly windows = signal<DesktopWindowDto[]>([]);
  protected readonly text = signal('');
  protected readonly keyButtons = KEY_BUTTONS;
  private readonly available = computed(() => !!this.status()?.available);
  private rfb: RFB | null = null;
  private destroyed = false;

  constructor() {
    // Phones drop the connection while the app is in the background:
    // back in front (or online again), a lost connection comes back.
    const resume = () => {
      if (
        document.visibilityState === 'visible' &&
        this.connection().state === 'disconnected'
      ) {
        void this.reconnect();
      }
    };
    document.addEventListener('visibilitychange', resume);
    addEventListener('online', resume);
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      document.removeEventListener('visibilitychange', resume);
      removeEventListener('online', resume);
      this.disconnect();
    });
    void this.load();
    // Connects once the desktop is there and the screen element exists.
    effect(() => {
      const element = this.screen()?.nativeElement;
      if (element && this.available()) {
        untracked(() => {
          if (!this.rfb) {
            void this.connect(element);
          }
        });
      }
    });
    effect(() => {
      const fit = this.fit();
      if (this.rfb) {
        this.applyView(this.rfb, fit);
      }
    });
  }

  protected program(window: DesktopWindowDto): string {
    const [, name] = window.windowClass.split('.');
    return name || window.windowClass;
  }

  protected async reconnect(): Promise<void> {
    this.disconnect();
    await this.load();
    const element = this.screen()?.nativeElement;
    if (element && this.available() && !this.rfb) {
      await this.connect(element);
    }
  }

  protected async toggleWindows(): Promise<void> {
    const show = !this.showWindows();
    this.showWindows.set(show);
    if (show) {
      await this.loadWindows();
    }
  }

  protected async activate(window: DesktopWindowDto): Promise<void> {
    this.busy.set(true);
    try {
      await firstValueFrom(this.api.activate(window.id));
      this.error.set(null);
      this.fit.set(true);
      if (matchMedia('(max-width: 839px)').matches) {
        this.showWindows.set(false);
      }
    } catch (error) {
      this.error.set(errorMessage(error, 'The window could not be shown'));
      await this.loadWindows();
    } finally {
      this.busy.set(false);
    }
  }

  protected async startChrome(): Promise<void> {
    this.busy.set(true);
    try {
      await firstValueFrom(this.api.startChrome());
      this.error.set(null);
      await this.load();
    } catch (error) {
      this.error.set(errorMessage(error, 'Chrome could not be started'));
    } finally {
      this.busy.set(false);
    }
  }

  protected typeText(): void {
    const rfb = this.rfb;
    const text = this.text();
    if (!rfb || !text) {
      return;
    }
    for (const character of text) {
      rfb.sendKey(keysymOf(character), null);
    }
    this.text.set('');
  }

  protected sendKey(key: KeyName): void {
    this.rfb?.sendKey(KEYSYMS[key], null);
  }

  private async load(): Promise<void> {
    this.loading.set(true);
    try {
      this.status.set(await firstValueFrom(this.api.status()));
      this.error.set(null);
    } catch (error) {
      this.error.set(errorMessage(error, 'The desktop could not be loaded'));
    } finally {
      this.loading.set(false);
    }
  }

  private async loadWindows(): Promise<void> {
    try {
      this.windows.set(await firstValueFrom(this.api.windows()));
    } catch (error) {
      this.error.set(errorMessage(error, 'The windows could not be loaded'));
    }
  }

  private async connect(element: HTMLElement): Promise<void> {
    this.connection.set({ state: 'connecting' });
    let Rfb: typeof RFB;
    try {
      Rfb = await this.loadRfb();
    } catch {
      // Offline, or a chunk of an older version after an update.
      if (!this.destroyed && !this.rfb) {
        this.connection.set({
          state: 'disconnected',
          reason: 'The desktop viewer could not be loaded.',
        });
      }
      return;
    }
    if (this.destroyed || this.rfb) {
      return;
    }
    const socket = this.openSocket(
      `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${DESKTOP_VNC_PATH}`,
    );
    let refusal: string | null = null;
    socket.addEventListener('close', (event) => {
      if (event.code === UNAVAILABLE_CLOSE_CODE) {
        refusal = event.reason;
      }
    });
    const rfb = new Rfb(element, socket, { shared: true });
    rfb.background = 'rgb(0, 0, 0)';
    rfb.qualityLevel = 6;
    rfb.compressionLevel = 2;
    this.applyView(rfb, this.fit());
    rfb.addEventListener('connect', () => {
      if (this.rfb === rfb) {
        this.connection.set({ state: 'connected' });
      }
    });
    rfb.addEventListener('disconnect', () => {
      if (this.rfb !== rfb) {
        return;
      }
      this.rfb = null;
      this.connection.set({
        state: 'disconnected',
        reason: refusal ?? 'The connection to the desktop ended.',
      });
      if (refusal) {
        void this.load();
      }
    });
    this.rfb = rfb;
  }

  private applyView(rfb: RFB, fit: boolean): void {
    rfb.scaleViewport = fit;
    rfb.clipViewport = !fit;
    // At full size, dragging moves the view (touch has no scroll bars).
    rfb.dragViewport = !fit;
  }

  private disconnect(): void {
    const rfb = this.rfb;
    this.rfb = null;
    rfb?.disconnect();
    if (!this.destroyed) {
      this.connection.set({ state: 'idle' });
    }
  }
}
