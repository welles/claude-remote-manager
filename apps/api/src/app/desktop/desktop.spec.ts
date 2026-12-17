import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { DESKTOP_VNC_PATH } from '@claude-remote-manager/shared-types';
import { rawRequest, startTestApp, type TestApp } from '../testing/test-app';
import type { DesktopConfig } from './desktop-config';
import { closeReason, DESKTOP_UNAVAILABLE_CLOSE_CODE } from './desktop.gateway';
import { DesktopService, NO_DESKTOP } from './desktop.service';

const DESKTOP: DesktopConfig = {
  display: ':10',
  displayNumber: 10,
  xauthority: '/nonexistent/.Xauthority',
  x11vncExecutable: '/nonexistent/x11vnc',
  wmctrlExecutable: '/nonexistent/wmctrl',
  systemdRunExecutable: '/nonexistent/systemd-run',
  chrome: null,
};

function open(app: TestApp, origin = `http://${app.host}`): WebSocket {
  return new WebSocket(`ws://${app.host}${DESKTOP_VNC_PATH}`, ['binary'], {
    headers: { Origin: origin },
  });
}

function closed(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) =>
    socket.once('close', (code, reason) =>
      resolve({ code, reason: reason.toString() }),
    ),
  );
}

describe('Desktop', () => {
  describe('without a desktop', () => {
    let app: TestApp;
    beforeAll(async () => {
      app = await startTestApp();
    });
    afterAll(() => app.close());

    it('says so, and has no windows', async () => {
      const status = await rawRequest(app.port, 'GET', '/api/desktop');
      expect(status.json()).toEqual({
        configured: false,
        available: false,
        reason: NO_DESKTOP,
        display: null,
        chrome: null,
      });
      const windows = await rawRequest(app.port, 'GET', '/api/desktop/windows');
      expect(windows.status).toBe(404);
    });

    it('closes the VNC stream with the reason', async () => {
      const socket = open(app);
      expect(await closed(socket)).toEqual({
        code: DESKTOP_UNAVAILABLE_CLOSE_CODE,
        reason: NO_DESKTOP,
      });
    });
  });

  describe('with a desktop', () => {
    let app: TestApp;
    let vncDir: string;
    let vnc: Server;
    let socketPath: string;
    let service: DesktopService;
    const received: Buffer[] = [];

    beforeAll(async () => {
      app = await startTestApp({ desktop: DESKTOP });
      vncDir = mkdtempSync(join(tmpdir(), 'crm-vnc-test-'));
      socketPath = join(vncDir, 'vnc.sock');
      // A VNC server that greets and echoes.
      vnc = createServer((connection) => {
        connection.write('RFB 003.008\n');
        connection.on('data', (data) => {
          received.push(data);
          connection.write(Buffer.concat([Buffer.from('echo:'), data]));
        });
      });
      await new Promise<void>((resolve) => vnc.listen(socketPath, resolve));
      service = app.app.get(DesktopService);
    });
    afterAll(async () => {
      await app.close();
      await new Promise((resolve) => vnc.close(resolve));
      rmSync(vncDir, { recursive: true, force: true });
    });

    it('pipes binary frames both ways and releases the server', async () => {
      const acquire = jest
        .spyOn(service, 'acquireVnc')
        .mockResolvedValue(socketPath);
      const release = jest.spyOn(service, 'releaseVnc');
      const socket = open(app);
      const messages: Buffer[] = [];
      const greeting = new Promise<void>((resolve) =>
        socket.on('message', (data: Buffer) => {
          messages.push(data);
          resolve();
        }),
      );
      // Sent before the VNC connection is up: kept and forwarded.
      socket.once('open', () => socket.send(Buffer.from([1, 2, 3])));
      await greeting;
      expect(socket.protocol).toBe('binary');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(Buffer.concat(messages).toString('latin1')).toBe(
        'RFB 003.008\necho:\u0001\u0002\u0003',
      );
      expect(Buffer.concat(received)).toEqual(Buffer.from([1, 2, 3]));
      socket.close();
      await closed(socket);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
      acquire.mockRestore();
      release.mockRestore();
    });

    it('releases the server when the client leaves during the start', async () => {
      let resolve: (path: string) => void = () => undefined;
      const acquire = jest
        .spyOn(service, 'acquireVnc')
        .mockReturnValue(new Promise((done) => (resolve = done)));
      const release = jest.spyOn(service, 'releaseVnc');
      const socket = open(app);
      await new Promise((done) => socket.once('open', done));
      socket.close();
      await closed(socket);
      resolve(socketPath);
      await new Promise((done) => setTimeout(done, 50));
      expect(release).toHaveBeenCalledTimes(1);
      acquire.mockRestore();
      release.mockRestore();
    });

    it('refuses foreign origins before connecting', async () => {
      const acquire = jest.spyOn(service, 'acquireVnc');
      const socket = open(app, 'https://evil.example');
      const error = await new Promise<Error>((resolve) =>
        socket.once('error', resolve),
      );
      expect(error.message).toMatch(/403/);
      expect(acquire).not.toHaveBeenCalled();
      acquire.mockRestore();
    });

    it('refuses window ids that are not ids', async () => {
      const response = await rawRequest(
        app.port,
        'POST',
        '/api/desktop/windows/-a/activate',
        { Origin: `http://${app.host}` },
      );
      expect(response.status).toBe(400);
    });
  });
});

describe('closeReason', () => {
  it('stays within 123 bytes, also with multi-byte characters', () => {
    expect(closeReason('short')).toBe('short');
    const long = closeReason('Ä'.repeat(100));
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(123);
    expect(long.endsWith('…')).toBe(true);
  });
});
