import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  type OnModuleDestroy,
} from '@nestjs/common';
import type {
  DesktopStatusDto,
  DesktopWindowDto,
} from '@claude-remote-manager/shared-types';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import {
  chromeRunning,
  startChrome,
  SYSTEM_CHROME_HOST,
  type ChromeHost,
} from './chrome';
import type { DesktopConfig } from './desktop-config';
import {
  findDesktopSession,
  NO_SESSION_ENVIRONMENT,
  PROC_PROBE,
  xToolEnvironment,
  type DesktopProbe,
  type DesktopSession,
} from './desktop-session';
import { parseWindowList, WINDOW_ID } from './desktop-windows';
import { VncServer } from './vnc-server';

const run = promisify(execFile);

/** How long session starts do not try to start Chrome after a failure. */
export const CHROME_RETRY_MS = 5 * 60_000;

/** How long a look at the desktop session is reused. */
const SESSION_CACHE_MS = 2_000;

/** What the service reads and starts on the machine; replaced in tests. */
export interface DesktopSystem {
  probe: DesktopProbe;
  chromeHost: ChromeHost;
  now: () => number;
}

export const DESKTOP_SYSTEM = Symbol('DESKTOP_SYSTEM');

const SYSTEM: DesktopSystem = {
  probe: PROC_PROBE,
  chromeHost: SYSTEM_CHROME_HOST,
  now: () => Date.now(),
};

/** Message when the server has no desktop configured. */
export const NO_DESKTOP = 'This server has no desktop (DESKTOP_DISPLAY)';

/**
 * The desktop of the machine: its state, its windows, the VNC server
 * behind `/api/desktop/vnc`, and Chrome for Claude in Chrome.
 */
@Injectable()
export class DesktopService implements OnModuleDestroy {
  private readonly logger = new Logger(DesktopService.name);
  private readonly config: DesktopConfig | null;
  /** Claude in Chrome through the bridge (`CHROME_BRIDGE=on`). */
  private readonly chromeBridge: boolean;
  private readonly vnc: VncServer | null;
  private chromeStart: Promise<string | null> | null = null;
  private chromeFailure: { at: number; reason: string } | null = null;
  private sessionCache: { at: number; session: DesktopSession } | null = null;
  private readonly system: DesktopSystem;

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    @Optional() @Inject(DESKTOP_SYSTEM) system?: DesktopSystem,
  ) {
    this.config = config.desktop;
    this.chromeBridge = config.chromeBridge;
    this.system = system ?? SYSTEM;
    this.vnc = config.desktop ? new VncServer(config.desktop) : null;
  }

  /**
   * The desktop session (see findDesktopSession), looked at most every
   * {@link SESSION_CACHE_MS}: it scans the user's processes.
   */
  private session(config: DesktopConfig): DesktopSession {
    const now = this.system.now();
    if (!this.sessionCache || now - this.sessionCache.at >= SESSION_CACHE_MS) {
      this.sessionCache = {
        at: now,
        session: findDesktopSession(config, this.system.probe),
      };
    }
    return this.sessionCache.session;
  }

  /** Whether Claude Code sessions get Claude in Chrome (`--chrome`). */
  get chromeEnabled(): boolean {
    return this.chromeBridge || this.config?.chrome != null;
  }

  status(): DesktopStatusDto {
    const config = this.config;
    if (!config) {
      return {
        configured: false,
        available: false,
        reason: NO_DESKTOP,
        display: null,
        chrome: null,
      };
    }
    const session = this.session(config);
    return {
      configured: true,
      available: session.found,
      reason: session.found ? null : session.reason,
      display: config.display,
      chrome: config.chrome
        ? { running: chromeRunning(config.chrome, this.system.chromeHost) }
        : null,
    };
  }

  async windows(): Promise<DesktopWindowDto[]> {
    const config = this.requireDesktop();
    const { stdout } = await this.wmctrl(config, ['-lGx']);
    return parseWindowList(stdout);
  }

  /** Brings a window to the front (and to its workspace), maximized. */
  async activate(id: string): Promise<void> {
    const config = this.requireDesktop();
    if (!WINDOW_ID.test(id)) {
      throw new BadRequestException('Not a window id');
    }
    const windows = parseWindowList(
      (await this.wmctrl(config, ['-lGx'])).stdout,
    );
    if (!windows.some((window) => window.id === id)) {
      throw new NotFoundException('No such window');
    }
    await this.wmctrl(config, ['-i', '-a', id]);
    await this.wmctrl(config, [
      '-i',
      '-r',
      id,
      '-b',
      'add,maximized_vert,maximized_horz',
    ]);
  }

  /**
   * Counts a viewer of the VNC stream; returns the server's socket. Each
   * successful call needs a {@link releaseVnc}.
   */
  async acquireVnc(): Promise<string> {
    const config = this.requireDesktop();
    const session = this.session(config);
    if (!session.found) {
      throw new ConflictException(session.reason);
    }
    return (this.vnc as VncServer).acquire();
  }

  releaseVnc(): void {
    this.vnc?.release();
  }

  /**
   * Makes sure Chrome runs on the desktop when Claude in Chrome is on:
   * starts it unless it runs. Never throws; resolves why it does not run,
   * `null` when it does. Missing preconditions (no desktop, no session
   * environment) are looked at on every call; after a start that was
   * tried and failed, session starts do not try again for
   * {@link CHROME_RETRY_MS} (each would wait for Chrome); the Desktop
   * page's button (`retry`) always tries.
   */
  async ensureChrome(retry = false): Promise<string | null> {
    if (this.chromeBridge) {
      // Chrome runs elsewhere; Claude Code finds it through the bridge.
      return null;
    }
    const config = this.config;
    if (!config?.chrome) {
      return 'Claude in Chrome is off on this server';
    }
    const chrome = config.chrome;
    const { chromeHost, now } = this.system;
    try {
      if (chromeRunning(chrome, chromeHost)) {
        this.chromeFailure = null;
        return null;
      }
      const session = findDesktopSession(config, this.system.probe);
      if (!session.found) {
        return session.reason;
      }
      if (!session.env) {
        return NO_SESSION_ENVIRONMENT;
      }
      if (
        !retry &&
        this.chromeFailure &&
        now() - this.chromeFailure.at < CHROME_RETRY_MS
      ) {
        return this.chromeFailure.reason;
      }
      const env = session.env;
      if (!this.chromeStart) {
        this.chromeStart = (async (): Promise<string | null> => {
          this.logger.log('Starting Chrome on the desktop');
          return (await startChrome(config, chrome, env, chromeHost))
            ? null
            : 'Chrome did not start';
        })()
          .catch((error: unknown) => `Chrome could not start: ${String(error)}`)
          .then((reason) => {
            if (reason) {
              this.logger.warn(`Chrome not started: ${reason}`);
            }
            this.chromeFailure = reason ? { at: now(), reason } : null;
            return reason;
          })
          .finally(() => {
            this.chromeStart = null;
          });
      }
      return await this.chromeStart;
    } catch (error) {
      return `Chrome could not start: ${String(error)}`;
    }
  }

  /** Starts Chrome for the Desktop page; 409 with the reason when it cannot. */
  async startChrome(): Promise<void> {
    this.requireDesktop();
    const reason = await this.ensureChrome(true);
    if (reason) {
      throw new ConflictException(reason);
    }
  }

  onModuleDestroy(): void {
    this.vnc?.stop();
  }

  private requireDesktop(): DesktopConfig {
    if (!this.config) {
      throw new NotFoundException(NO_DESKTOP);
    }
    return this.config;
  }

  private async wmctrl(
    config: DesktopConfig,
    args: string[],
  ): Promise<{ stdout: string }> {
    try {
      return await run(config.wmctrlExecutable, args, {
        env: xToolEnvironment(config),
        timeout: 5_000,
        maxBuffer: 1024 * 1024,
      });
    } catch (error) {
      const session = this.session(config);
      if (!session.found) {
        throw new ConflictException(session.reason);
      }
      throw error;
    }
  }
}
