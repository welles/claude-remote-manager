import { loadChromeBridge, loadDesktop, parseDisplay } from './desktop-config';

const from =
  (env: Record<string, string>) =>
  (name: string): string | undefined =>
    env[name];

describe('loadDesktop', () => {
  it('is off without DESKTOP_DISPLAY', () => {
    expect(loadDesktop(from({}), '/home/u')).toBeNull();
  });

  it('reads the display with defaults', () => {
    expect(loadDesktop(from({ DESKTOP_DISPLAY: ':10' }), '/home/u')).toEqual({
      display: ':10',
      displayNumber: 10,
      xauthority: '/home/u/.Xauthority',
      x11vncExecutable: 'x11vnc',
      wmctrlExecutable: 'wmctrl',
      systemdRunExecutable: 'systemd-run',
      chrome: null,
    });
  });

  it('reads Chrome and the executables', () => {
    expect(
      loadDesktop(
        from({
          DESKTOP_DISPLAY: ':0.0',
          DESKTOP_XAUTHORITY: '/run/x/auth',
          X11VNC_EXECUTABLE: '/nix/x11vnc',
          WMCTRL_EXECUTABLE: '/nix/wmctrl',
          SYSTEMD_RUN_EXECUTABLE: '/nix/systemd-run',
          DESKTOP_CHROME: 'on',
          CHROME_EXECUTABLE: '/nix/chrome',
        }),
        '/home/u',
      ),
    ).toEqual({
      display: ':0.0',
      displayNumber: 0,
      xauthority: '/run/x/auth',
      x11vncExecutable: '/nix/x11vnc',
      wmctrlExecutable: '/nix/wmctrl',
      systemdRunExecutable: '/nix/systemd-run',
      chrome: {
        executable: '/nix/chrome',
        userDataDir: '/home/u/.config/google-chrome',
      },
    });
  });

  it('refuses remote displays, unknown settings and Chrome without a display', () => {
    expect(() => loadDesktop(from({ DESKTOP_DISPLAY: 'host:0' }))).toThrow(
      /local X display/,
    );
    expect(() =>
      loadDesktop(from({ DESKTOP_DISPLAY: ':1', DESKTOP_CHROME: 'yes' })),
    ).toThrow(/on or off/);
    expect(() => loadDesktop(from({ DESKTOP_CHROME: 'on' }))).toThrow(
      /needs DESKTOP_DISPLAY/,
    );
  });
});

describe('loadChromeBridge', () => {
  it('is off by default, on with on, and refuses anything else', () => {
    expect(loadChromeBridge(from({}))).toBe(false);
    expect(loadChromeBridge(from({ CHROME_BRIDGE: 'off' }))).toBe(false);
    expect(loadChromeBridge(from({ CHROME_BRIDGE: 'on' }))).toBe(true);
    expect(() => loadChromeBridge(from({ CHROME_BRIDGE: 'yes' }))).toThrow(
      /on or off/,
    );
  });
});

describe('parseDisplay', () => {
  it('takes local displays only', () => {
    expect(parseDisplay(':10')).toBe(10);
    expect(parseDisplay(':10.0')).toBe(10);
    expect(parseDisplay('localhost:10')).toBeNull();
    expect(parseDisplay('10')).toBeNull();
  });
});
