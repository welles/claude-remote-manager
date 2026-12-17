import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DesktopConfig } from './desktop-config';
import { VncServer, x11vncArguments, type Spawner } from './vnc-server';

const CONFIG: DesktopConfig = {
  display: ':10',
  displayNumber: 10,
  xauthority: '/home/u/.Xauthority',
  x11vncExecutable: '/nix/x11vnc',
  wmctrlExecutable: 'wmctrl',
  systemdRunExecutable: 'systemd-run',
  chrome: null,
};

class FakeChild extends EventEmitter {
  pid = 4242;
  stderr = new EventEmitter();
  killed: string[] = [];
  kill(signal: string): boolean {
    this.killed.push(signal);
    this.emit('exit', null, signal);
    return true;
  }
}

/** A spawner whose x11vnc opens its socket at once (or never). */
function fakeSpawner(opens = true) {
  const children: FakeChild[] = [];
  const calls: { command: string; args: string[] }[] = [];
  const spawner: Spawner = (command, args) => {
    calls.push({ command, args });
    const child = new FakeChild();
    children.push(child);
    if (opens) {
      writeFileSync(args[args.indexOf('-unixsock') + 1], '');
    }
    return child as unknown as ChildProcess;
  };
  return { spawner, children, calls };
}

describe('x11vncArguments', () => {
  it('listens on the socket only, without a TCP port', () => {
    const args = x11vncArguments(CONFIG, '/tmp/d/vnc.sock');
    expect(args).toEqual(
      expect.arrayContaining([
        '-display',
        ':10',
        '-auth',
        '/home/u/.Xauthority',
      ]),
    );
    expect(args[args.indexOf('-unixsock') + 1]).toBe('/tmp/d/vnc.sock');
    expect(args[args.indexOf('-rfbport') + 1]).toBe('0');
    expect(args[args.indexOf('-rfbportv6') + 1]).toBe('-1');
    expect(args).toEqual(expect.arrayContaining(['-no6', '-localhost']));
  });
});

describe('VncServer', () => {
  it('starts once for all viewers and stops after the last left', async () => {
    jest.useFakeTimers({
      doNotFake: ['setInterval', 'nextTick', 'setImmediate'],
    });
    try {
      const { spawner, children, calls } = fakeSpawner();
      const server = new VncServer(CONFIG, spawner, 1_000, 5_000, () => false);
      const [first, second] = await Promise.all([
        server.acquire(),
        server.acquire(),
      ]);
      expect(first).toBe(second);
      expect(calls).toHaveLength(1);
      expect(calls[0].command).toBe('/nix/x11vnc');
      server.release();
      jest.advanceTimersByTime(5_000);
      expect(server.running).toBe(true);
      server.release();
      jest.advanceTimersByTime(999);
      expect(server.running).toBe(true);
      jest.advanceTimersByTime(1);
      expect(server.running).toBe(false);
      expect(children[0].killed).toEqual(['SIGTERM']);
      expect(existsSync(dirname(first))).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps running when a viewer comes back in time', async () => {
    const { spawner, calls } = fakeSpawner();
    const server = new VncServer(CONFIG, spawner, 50, 5_000, () => false);
    await server.acquire();
    server.release();
    await server.acquire();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(server.running).toBe(true);
    expect(calls).toHaveLength(1);
    server.stop();
  });

  it('fails when x11vnc ends at the start, and starts again later', async () => {
    const { spawner, children, calls } = fakeSpawner(false);
    const server = new VncServer(CONFIG, spawner, 50, 5_000, () => false);
    const attempt = server.acquire();
    children[0].stderr.emit('data', Buffer.from('cannot open display\n'));
    children[0].emit('exit', 1, null);
    await expect(attempt).rejects.toThrow(/cannot open display/);
    expect(server.running).toBe(false);
    const again = server.acquire();
    expect(calls).toHaveLength(2);
    children[1].emit('exit', 1, null);
    await expect(again).rejects.toThrow(/ended at the start/);
  });

  it('gives up when the socket does not appear in time', async () => {
    const { spawner, children } = fakeSpawner(false);
    const server = new VncServer(CONFIG, spawner, 50, 100, () => false);
    await expect(server.acquire()).rejects.toThrow(/did not start in time/);
    expect(children[0].killed).toEqual(['SIGTERM']);
  });

  it('stops a server that listens on TCP after all', async () => {
    const { spawner, children } = fakeSpawner();
    const server = new VncServer(
      CONFIG,
      spawner,
      50,
      5_000,
      (pid) => pid === 4242,
    );
    await expect(server.acquire()).rejects.toThrow(/TCP port/);
    expect(children[0].killed).toEqual(['SIGTERM']);
    expect(server.running).toBe(false);
  });

  it('stops a start that is stopped meanwhile', async () => {
    const { spawner, children } = fakeSpawner(false);
    const server = new VncServer(CONFIG, spawner, 50, 5_000, () => false);
    const attempt = server.acquire();
    server.stop();
    await expect(attempt).rejects.toThrow();
    expect(children[0].killed).toEqual(['SIGTERM']);
  });
});
