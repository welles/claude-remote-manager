import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { DesktopConfig } from './desktop-config';
import { xToolEnvironment } from './desktop-session';

/** How long the server stays after the last viewer left. */
export const VNC_IDLE_STOP_MS = 30_000;
/** How long the server may take to open its socket. */
export const VNC_START_TIMEOUT_MS = 10_000;

/** Starts a process; replaced in tests. */
export type Spawner = (
  command: string,
  args: string[],
  env: Record<string, string>,
) => ChildProcess;

const defaultSpawner: Spawner = (command, args, env) =>
  spawn(command, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });

/** The arguments of `x11vnc` for the display, listening on `socket` only. */
export function x11vncArguments(
  config: DesktopConfig,
  socket: string,
): string[] {
  return [
    '-display',
    config.display,
    '-auth',
    config.xauthority,
    // A Unix socket in a directory only the user can enter, and no TCP
    // port: no other user of the machine can connect, so no password.
    '-unixsock',
    socket,
    '-rfbport',
    '0',
    '-nopw',
    '-shared',
    '-forever',
    // Keys by keysym through the server's keyboard layout (a German layout
    // on the desktop, any layout in the browser).
    '-xkb',
    '-noxrecord',
    '-quiet',
  ];
}

/**
 * `x11vnc` on the desktop, run while someone looks: the first viewer
 * starts it, it ends {@link VNC_IDLE_STOP_MS} after the last one left.
 */
export class VncServer {
  private readonly logger = new Logger(VncServer.name);
  private process: ChildProcess | null = null;
  private starting: Promise<string> | null = null;
  private directory: string | null = null;
  private viewers = 0;
  private stopTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: DesktopConfig,
    private readonly spawner: Spawner = defaultSpawner,
    private readonly idleStopMs = VNC_IDLE_STOP_MS,
    private readonly startTimeoutMs = VNC_START_TIMEOUT_MS,
  ) {}

  /**
   * Counts a viewer and returns the server's socket, starting it if
   * needed. Every successful call needs a {@link release}.
   */
  async acquire(): Promise<string> {
    this.viewers++;
    this.cancelStop();
    try {
      return await this.ensureRunning();
    } catch (error) {
      this.release();
      throw error;
    }
  }

  release(): void {
    this.viewers = Math.max(0, this.viewers - 1);
    if (this.viewers === 0 && !this.stopTimer) {
      this.stopTimer = setTimeout(() => {
        this.stopTimer = null;
        if (this.viewers === 0) {
          this.stop();
        }
      }, this.idleStopMs);
      this.stopTimer.unref();
    }
  }

  get running(): boolean {
    return this.process !== null;
  }

  stop(): void {
    this.cancelStop();
    const child = this.process;
    this.process = null;
    this.starting = null;
    child?.kill('SIGTERM');
    this.removeDirectory();
  }

  private cancelStop(): void {
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
  }

  private ensureRunning(): Promise<string> {
    if (this.starting) {
      return this.starting;
    }
    const starting = this.start();
    this.starting = starting;
    starting.catch(() => {
      if (this.starting === starting) {
        this.starting = null;
      }
    });
    return starting;
  }

  private start(): Promise<string> {
    this.removeDirectory();
    // mkdtemp creates the directory with mode 0700.
    const directory = mkdtempSync(join(tmpdir(), 'crm-desktop-'));
    this.directory = directory;
    const socket = join(directory, 'vnc.sock');
    const child = this.spawner(
      this.config.x11vncExecutable,
      x11vncArguments(this.config, socket),
      xToolEnvironment(this.config),
    );
    this.process = child;
    const stderr: string[] = [];
    child.stderr?.on('data', (data: Buffer) => {
      stderr.push(...data.toString().split('\n').filter(Boolean));
      stderr.splice(0, Math.max(0, stderr.length - 20));
    });
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (error: Error | null) => {
        if (settled) {
          return;
        }
        settled = true;
        clearInterval(poll);
        clearTimeout(timeout);
        if (error) {
          if (this.process === child) {
            this.stop();
          }
          reject(error);
        } else {
          resolve(socket);
        }
      };
      const poll = setInterval(() => {
        if (existsSync(socket)) {
          finish(null);
        }
      }, 100);
      const timeout = setTimeout(
        () => finish(new Error('x11vnc did not start in time')),
        this.startTimeoutMs,
      );
      child.once('error', (error) =>
        finish(new Error(`x11vnc could not start: ${error.message}`)),
      );
      child.once('exit', (code, signal) => {
        if (this.process === child) {
          this.logger.warn(
            `x11vnc ended (${signal ?? `exit code ${code}`}): ${stderr.slice(-3).join(' / ')}`,
          );
          this.process = null;
          this.starting = null;
          this.removeDirectory();
        }
        finish(
          new Error(
            `x11vnc ended at the start: ${stderr.slice(-3).join(' / ') || `exit code ${code}`}`,
          ),
        );
      });
    });
  }

  private removeDirectory(): void {
    if (this.directory) {
      rmSync(this.directory, { recursive: true, force: true });
      this.directory = null;
    }
  }
}
