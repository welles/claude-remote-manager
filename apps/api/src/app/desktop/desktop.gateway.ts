import { connect, type Socket } from 'node:net';
import { Logger } from '@nestjs/common';
import { WebSocketGateway, type OnGatewayConnection } from '@nestjs/websockets';
import type { RawData, WebSocket } from 'ws';
import { DESKTOP_VNC_PATH } from '@claude-remote-manager/shared-types';
import { DesktopService } from './desktop.service';

/** Close code when the desktop cannot be shown (reason: why). */
export const DESKTOP_UNAVAILABLE_CLOSE_CODE = 4409;
/** Stop reading from the VNC server while this much waits for the browser. */
const HIGH_WATER_MARK = 4 * 1024 * 1024;
/** Read again once the browser took this much of it. */
const LOW_WATER_MARK = 1024 * 1024;

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
}

/** WebSocket close reasons are limited to 123 bytes. */
function closeReason(text: string): string {
  return Buffer.byteLength(text) <= 123 ? text : `${text.slice(0, 110)}…`;
}

/**
 * The desktop's VNC stream for noVNC in the web app: every WebSocket
 * connection gets a connection of its own to the VNC server, and the
 * binary frames go both ways unchanged (RFB). Host, origin and sign-in
 * are checked by the app's WebSocket adapter as for `/api/ws`.
 */
@WebSocketGateway({ path: DESKTOP_VNC_PATH })
export class DesktopGateway implements OnGatewayConnection {
  private readonly logger = new Logger(DesktopGateway.name);

  constructor(private readonly desktop: DesktopService) {}

  async handleConnection(client: WebSocket): Promise<void> {
    const pending: Buffer[] = [];
    let vnc: Socket | null = null;
    let connected = false;
    let closed = false;
    let acquired = false;
    const release = () => {
      if (acquired) {
        acquired = false;
        this.desktop.releaseVnc();
      }
    };
    client.on('message', (data: RawData) => {
      const buffer = toBuffer(data);
      if (vnc && connected) {
        vnc.write(buffer);
      } else {
        pending.push(buffer);
      }
    });
    client.once('close', () => {
      closed = true;
      vnc?.destroy();
      release();
    });
    client.on('error', () => client.terminate());
    let socketPath: string;
    try {
      socketPath = await this.desktop.acquireVnc();
      acquired = true;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'The desktop cannot be shown';
      client.close(DESKTOP_UNAVAILABLE_CLOSE_CODE, closeReason(message));
      return;
    }
    if (closed) {
      release();
      return;
    }
    const socket = connect(socketPath);
    vnc = socket;
    socket.on('connect', () => {
      connected = true;
      for (const buffer of pending.splice(0)) {
        socket.write(buffer);
      }
    });
    socket.on('data', (chunk: Buffer) => {
      client.send(chunk, { binary: true }, () => {
        if (socket.isPaused() && client.bufferedAmount < LOW_WATER_MARK) {
          socket.resume();
        }
      });
      if (client.bufferedAmount > HIGH_WATER_MARK) {
        socket.pause();
      }
    });
    socket.on('error', (error) => {
      this.logger.warn(`VNC connection failed: ${error.message}`);
    });
    socket.on('close', () => {
      if (!closed) {
        client.close(1011, 'The desktop connection ended');
      }
      release();
    });
  }
}
