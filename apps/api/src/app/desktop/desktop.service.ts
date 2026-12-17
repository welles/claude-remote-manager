import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
} from '@nestjs/common';
import type {
  DesktopStatusDto,
  DesktopWindowDto,
} from '@claude-remote-manager/shared-types';
import { APP_CONFIG, type AppConfig } from '../config/app-config';
import { chromeRunning, startChrome } from './chrome';
import type { DesktopConfig } from './desktop-config';
import {
  findDesktopSession,
  NO_SESSION_ENVIRONMENT,
  xToolEnvironment,
  type DesktopSession,
} from './desktop-session';
import { parseWindowList, WINDOW_ID } from './desktop-windows';
import { VncServer } from './vnc-server';

const run = promisify(execFile);

/** How long session starts do not try to start Chrome after a failure. */
export const CHROME_RETRY_MS = 5 * 60_000;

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
  private readonly vnc: VncServer | null;
  private chromeStart: Promise<string | null> | null = null;
  private chromeFailure: { at: number; reason: string } | null = null;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.config = config.desktop;
    this.vnc = config.desktop ? new VncServer(config.desktop) : null;
  }

  /** Whether Claude Code sessions get Claude in Chrome (`--chrome`). */
  get chromeEnabled(): boolean {
    return this.config?.chrome != null;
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
    const session = findDesktopSession(config);
    return {
      configured: true,
      available: session.found,
      reason: session.found ? null : session.reason,
      display: config.display,
      chrome: config.chrome ? { running: chromeRunning(config.chrome) } : null,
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
    const session = findDesktopSession(config);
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
   * `null` when it does. After a failed start, session starts do not try
   * again for {@link CHROME_RETRY_MS} (each would wait for Chrome); the
   * Desktop page's button always tries.
   */
  async ensureChrome(retry = false): Promise<string | null> {
    const config = this.config;
    if (!config?.chrome) {
      return 'Claude in Chrome is off on this server';
    }
    const chrome = config.chrome;
    if (chromeRunning(chrome)) {
      this.chromeFailure = null;
      return null;
    }
    if (
      !retry &&
      this.chromeFailure &&
      Date.now() - this.chromeFailure.at < CHROME_RETRY_MS
    ) {
      return this.chromeFailure.reason;
    }
    if (!this.chromeStart) {
      this.chromeStart = (async (): Promise<string | null> => {
        const session: DesktopSession = findDesktopSession(config);
        if (!session.found) {
          return session.reason;
        }
        if (!session.env) {
          return NO_SESSION_ENVIRONMENT;
        }
        this.logger.log('Starting Chrome on the desktop');
        return (await startChrome(config, chrome, session.env))
          ? null
          : 'Chrome did not start';
      })()
        .catch((error: unknown) => `Chrome could not start: ${String(error)}`)
        .then((reason) => {
          if (reason) {
            this.logger.warn(`Chrome not started: ${reason}`);
          }
          this.chromeFailure = reason ? { at: Date.now(), reason } : null;
          return reason;
        })
        .finally(() => {
          this.chromeStart = null;
        });
    }
    return this.chromeStart;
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
      const session = findDesktopSession(config);
      if (!session.found) {
        throw new ConflictException(session.reason);
      }
      throw error;
    }
  }
}
