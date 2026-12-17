import {
  chromeLaunchArguments,
  chromeRunning,
  startChrome,
  chromeEnvironment,
  type ChromeHost,
} from './chrome';
import type { ChromeConfig, DesktopConfig } from './desktop-config';

const CHROME: ChromeConfig = {
  executable: '/nix/chrome',
  userDataDir: '/home/u/.config/google-chrome',
};
const CONFIG: DesktopConfig = {
  display: ':10',
  displayNumber: 10,
  xauthority: '/home/u/.Xauthority',
  x11vncExecutable: 'x11vnc',
  wmctrlExecutable: 'wmctrl',
  systemdRunExecutable: '/nix/systemd-run',
  chrome: CHROME,
};

function host(overrides: Partial<ChromeHost> = {}): ChromeHost {
  return {
    profileLock: () => 'box-42',
    command: () => 'chrome',
    hostname: () => 'box',
    systemdRun: jest.fn().mockResolvedValue(undefined),
    sleep: () => Promise.resolve(),
    ...overrides,
  };
}

describe('chromeRunning', () => {
  it('needs the lock of this host and a Chrome process behind it', () => {
    expect(chromeRunning(CHROME, host())).toBe(true);
    expect(chromeRunning(CHROME, host({ profileLock: () => null }))).toBe(
      false,
    );
    expect(chromeRunning(CHROME, host({ hostname: () => 'other' }))).toBe(
      false,
    );
    // A stale lock: the process is gone or another program has the pid.
    expect(chromeRunning(CHROME, host({ command: () => null }))).toBe(false);
    expect(chromeRunning(CHROME, host({ command: () => 'bash' }))).toBe(false);
    expect(
      chromeRunning(CHROME, host({ command: () => 'chrome_crashpad' })),
    ).toBe(false);
    expect(chromeRunning(CHROME, host({ command: () => 'chromedriver' }))).toBe(
      false,
    );
  });

  it('reads host names with dashes', () => {
    expect(
      chromeRunning(
        CHROME,
        host({ profileLock: () => 'my-box-7', hostname: () => 'my-box' }),
      ),
    ).toBe(true);
  });
});

describe('chromeLaunchArguments', () => {
  it('runs Chrome as a user unit, naming the variables only', () => {
    expect(
      chromeLaunchArguments(
        CHROME,
        ['DISPLAY', 'DBUS_SESSION_BUS_ADDRESS'],
        'crm-chrome-1',
      ),
    ).toEqual([
      '--user',
      '--collect',
      '--quiet',
      '--unit=crm-chrome-1',
      '--description=Google Chrome (started by Claude Remote Manager)',
      '--setenv=DISPLAY',
      '--setenv=DBUS_SESSION_BUS_ADDRESS',
      '--',
      '/nix/chrome',
      '--user-data-dir=/home/u/.config/google-chrome',
    ]);
  });
});

describe('chromeEnvironment', () => {
  it('passes the session variables and reaches the user manager', () => {
    expect(
      chromeEnvironment(
        CONFIG,
        {
          XDG_RUNTIME_DIR: '/run/user/1000',
          DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
          DISPLAY: ':10.0',
          'BAD-NAME': 'x',
          MULTI: 'a\nb',
          PATH: '/session/bin',
        },
        { PATH: '/bin', HOME: '/home/u' },
      ),
    ).toEqual({
      PATH: '/session/bin',
      HOME: '/home/u',
      DISPLAY: ':10',
      XDG_RUNTIME_DIR: '/run/user/1000',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    });
  });
});

describe('startChrome', () => {
  it('does nothing while Chrome runs', async () => {
    const fake = host();
    expect(await startChrome(CONFIG, CHROME, {}, fake)).toBe(true);
    expect(fake.systemdRun).not.toHaveBeenCalled();
  });

  it('starts Chrome and waits for its lock', async () => {
    let started = false;
    const fake = host({
      profileLock: () => (started ? 'box-42' : null),
      systemdRun: jest.fn().mockImplementation(async () => {
        started = true;
      }),
    });
    expect(await startChrome(CONFIG, CHROME, { A: '1' }, fake)).toBe(true);
    expect(fake.systemdRun).toHaveBeenCalledWith(
      '/nix/systemd-run',
      expect.arrayContaining(['--setenv=A', '/nix/chrome']),
      expect.objectContaining({ A: '1', XDG_RUNTIME_DIR: expect.any(String) }),
    );
  });

  it('gives up when Chrome does not come up', async () => {
    const fake = host({ profileLock: () => null });
    expect(await startChrome(CONFIG, CHROME, {}, fake, 0)).toBe(false);
  });
});
