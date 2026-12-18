import { testAppConfig } from '../config/app-config';
import type { ChromeHost } from './chrome';
import type { DesktopConfig } from './desktop-config';
import { NO_DISPLAY, NO_SESSION_ENVIRONMENT } from './desktop-session';
import {
  CHROME_RETRY_MS,
  DesktopService,
  type DesktopSystem,
} from './desktop.service';

const DESKTOP: DesktopConfig = {
  display: ':10',
  displayNumber: 10,
  xauthority: '/home/u/.Xauthority',
  x11vncExecutable: 'x11vnc',
  wmctrlExecutable: 'wmctrl',
  systemdRunExecutable: 'systemd-run',
  chrome: { executable: '/nix/chrome', userDataDir: '/home/u/.config/chrome' },
};

const SESSION_ENV = {
  DISPLAY: ':10',
  DBUS_SESSION_BUS_ADDRESS: 'unix:path=/bus',
  XDG_CURRENT_DESKTOP: 'X-Cinnamon',
};

/** A machine whose Chrome starts (or not) when systemd-run runs. */
function machine({
  socket = true,
  env = SESSION_ENV as Record<string, string> | null,
  starts = true,
  fails = false,
} = {}) {
  const state = {
    running: false,
    socket,
    env,
    starts,
    fails,
    clock: 1_000_000,
    runs: 0,
  };
  const chromeHost: ChromeHost = {
    profileLock: () => (state.running ? 'box-7' : null),
    command: () => 'chrome',
    hostname: () => 'box',
    systemdRun: async () => {
      state.runs++;
      await Promise.resolve();
      if (state.fails) {
        throw new Error('no user manager');
      }
      state.running = state.starts;
    },
    sleep: () => Promise.resolve(),
  };
  const system: DesktopSystem = {
    probe: {
      displaySocket: () => state.socket,
      ownProcesses: () => (state.env ? [1] : []),
      environment: () => state.env,
    },
    chromeHost,
    now: () => state.clock,
  };
  const service = new DesktopService(
    testAppConfig('/tmp/unused', { desktop: DESKTOP }),
    system,
  );
  return { state, service };
}

describe('DesktopService with CHROME_BRIDGE', () => {
  it('turns Chrome on without a desktop and starts nothing', async () => {
    const service = new DesktopService(
      testAppConfig('/tmp/unused', { chromeBridge: true }),
    );
    expect(service.chromeEnabled).toBe(true);
    expect(await service.ensureChrome()).toBeNull();
    expect(service.status().configured).toBe(false);
  });

  it('is off without the bridge or a desktop', async () => {
    const service = new DesktopService(testAppConfig('/tmp/unused'));
    expect(service.chromeEnabled).toBe(false);
    expect(await service.ensureChrome()).toMatch(/off on this server/);
  });
});

describe('DesktopService.ensureChrome', () => {
  it('starts Chrome once for concurrent sessions', async () => {
    const { state, service } = machine();
    expect(
      await Promise.all([service.ensureChrome(), service.ensureChrome()]),
    ).toEqual([null, null]);
    expect(state.runs).toBe(1);
    expect(await service.ensureChrome()).toBeNull();
    expect(state.runs).toBe(1);
  });

  it('does not try again for a while after a failed start; the button does', async () => {
    const { state, service } = machine({ starts: false });
    expect(await service.ensureChrome()).toBe('Chrome did not start');
    expect(await service.ensureChrome()).toBe('Chrome did not start');
    expect(state.runs).toBe(1);
    state.starts = true;
    expect(await service.ensureChrome(true)).toBeNull();
    expect(state.runs).toBe(2);
  });

  it('tries again after the pause', async () => {
    const { state, service } = machine({ starts: false });
    await service.ensureChrome();
    state.starts = true;
    state.clock += CHROME_RETRY_MS;
    expect(await service.ensureChrome()).toBeNull();
    expect(state.runs).toBe(2);
  });

  it('turns a failing systemd-run into a reason', async () => {
    const { service } = machine({ fails: true });
    expect(await service.ensureChrome()).toMatch(
      /Chrome could not start: .*no user manager/,
    );
  });

  it('checks missing preconditions every time, without the pause', async () => {
    const { state, service } = machine({ socket: false });
    expect(await service.ensureChrome()).toBe(NO_DISPLAY);
    state.socket = true;
    state.env = { DISPLAY: ':10' };
    expect(await service.ensureChrome()).toBe(NO_SESSION_ENVIRONMENT);
    expect(state.runs).toBe(0);
    state.env = SESSION_ENV;
    expect(await service.ensureChrome()).toBeNull();
    expect(state.runs).toBe(1);
  });

  it('is off without Chrome', async () => {
    const service = new DesktopService(
      testAppConfig('/tmp/unused', { desktop: { ...DESKTOP, chrome: null } }),
    );
    expect(service.chromeEnabled).toBe(false);
    expect(await service.ensureChrome()).toMatch(/off/);
  });
});
