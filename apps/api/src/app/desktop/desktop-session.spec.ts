import type { DesktopConfig } from './desktop-config';
import {
  findDesktopSession,
  NO_DISPLAY,
  parseEnviron,
  type DesktopProbe,
} from './desktop-session';

const CONFIG: DesktopConfig = {
  display: ':10',
  displayNumber: 10,
  xauthority: '/home/u/.Xauthority',
  x11vncExecutable: 'x11vnc',
  wmctrlExecutable: 'wmctrl',
  systemdRunExecutable: 'systemd-run',
  chrome: null,
};

function probe(
  environments: Record<number, Record<string, string> | null>,
  socket = true,
): DesktopProbe {
  return {
    displaySocket: (number) => socket && number === 10,
    ownProcesses: () => Object.keys(environments).map(Number),
    environment: (pid) => environments[pid] ?? null,
  };
}

describe('findDesktopSession', () => {
  it('takes the oldest process of the session itself, with its variables', () => {
    const session = findDesktopSession(
      CONFIG,
      probe({
        // The X server and xrdp's helpers come first and lack the session.
        5: { DISPLAY: ':10' },
        6: { DISPLAY: ':10', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/bus' },
        7: null,
        8: {
          DISPLAY: ':0',
          DBUS_SESSION_BUS_ADDRESS: 'x',
          DESKTOP_SESSION: 'y',
        },
        9: {
          DISPLAY: ':10.0',
          DBUS_SESSION_BUS_ADDRESS: 'unix:path=/bus',
          XDG_CURRENT_DESKTOP: 'X-Cinnamon',
          XDG_DATA_DIRS: '/share',
          LC_TIME: 'de_DE.UTF-8',
          INVOCATION_ID: 'abc',
          NOTIFY_SOCKET: '/run/notify',
          CRM_SECRET_X: 'secret',
        },
        12: {
          DISPLAY: ':10',
          DBUS_SESSION_BUS_ADDRESS: 'unix:path=/other',
          DESKTOP_SESSION: 'later',
        },
      }),
    );
    expect(session).toEqual({
      found: true,
      env: {
        DISPLAY: ':10',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/bus',
        XDG_CURRENT_DESKTOP: 'X-Cinnamon',
        XDG_DATA_DIRS: '/share',
        LC_TIME: 'de_DE.UTF-8',
        XAUTHORITY: '/home/u/.Xauthority',
      },
    });
  });

  it('keeps the session own X authority', () => {
    const session = findDesktopSession(
      CONFIG,
      probe({
        3: {
          DISPLAY: ':10',
          XAUTHORITY: '/tmp/auth',
          DBUS_SESSION_BUS_ADDRESS: 'b',
          DESKTOP_SESSION: 'c',
        },
      }),
    );
    expect(session.found && session.env?.['XAUTHORITY']).toBe('/tmp/auth');
  });

  it('shows a desktop without the session environment, but gives none', () => {
    expect(
      findDesktopSession(CONFIG, probe({ 3: { DISPLAY: ':10' } })),
    ).toEqual({ found: true, env: null });
  });

  it('finds nothing without the X socket or a process on the display', () => {
    expect(
      findDesktopSession(CONFIG, probe({ 3: { DISPLAY: ':10' } }, false)),
    ).toEqual({ found: false, reason: NO_DISPLAY });
    expect(findDesktopSession(CONFIG, probe({ 3: { DISPLAY: ':1' } }))).toEqual(
      { found: false, reason: NO_DISPLAY },
    );
    // `ssh -X` gives localhost:10, a TCP display, not the desktop :10.
    expect(
      findDesktopSession(
        CONFIG,
        probe({
          3: {
            DISPLAY: 'localhost:10.0',
            DBUS_SESSION_BUS_ADDRESS: 'b',
            DESKTOP_SESSION: 'c',
          },
        }),
      ),
    ).toEqual({ found: false, reason: NO_DISPLAY });
  });
});

describe('parseEnviron', () => {
  it('splits NUL-separated variables, values may hold =', () => {
    expect(parseEnviron(Buffer.from('A=1\0B=x=y\0\0broken\0'))).toEqual({
      A: '1',
      B: 'x=y',
    });
  });
});
