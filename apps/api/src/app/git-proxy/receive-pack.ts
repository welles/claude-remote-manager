/**
 * The parts of git's smart HTTP protocol the git proxy reads and writes
 * for pushes (`git-receive-pack`, see gitprotocol-pack(5) and
 * gitprotocol-common(5)): the commands at the start of the request, and a
 * report that refuses them.
 */

/** An all-zero object ID: a ref that does not exist (create or delete). */
const ZERO_OID = /^0+$/;
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** Largest command section read before the pack (many refs fit in it). */
export const MAX_COMMANDS_BYTES = 1024 * 1024;

/** One ref update of a push. */
export interface PushCommand {
  oldOid: string;
  newOid: string;
  ref: string;
}

export interface PushRequestHead {
  commands: PushCommand[];
  /** The capabilities the client asked for (after the first NUL). */
  capabilities: string[];
  /** Bytes of the request the commands took, up to and with the flush. */
  length: number;
}

/** The request is not a push request the proxy understands. */
export class PushProtocolError extends Error {}

/**
 * Reads the command section of a receive-pack request from its first
 * bytes: optional `shallow` lines, then the commands, ended by a flush
 * packet. `null` while the section is not complete yet. A lone flush is
 * git's probe before a large push (`http.postBuffer`): no commands, it
 * updates nothing. Push certificates are refused (they would need
 * checking); so is anything malformed.
 */
export function parsePushRequest(data: Buffer): PushRequestHead | null {
  let offset = 0;
  const commands: PushCommand[] = [];
  let capabilities: string[] = [];
  while (true) {
    if (data.length < offset + 4) {
      return null;
    }
    const header = data.toString('latin1', offset, offset + 4);
    if (!/^[0-9a-f]{4}$/.test(header)) {
      throw new PushProtocolError('malformed packet length');
    }
    const size = parseInt(header, 16);
    if (size === 0) {
      return { commands, capabilities, length: offset + 4 };
    }
    if (size < 4) {
      throw new PushProtocolError(`unexpected packet ${header}`);
    }
    if (data.length < offset + size) {
      return null;
    }
    let line = data.subarray(offset + 4, offset + size).toString('utf8');
    offset += size;
    if (line.endsWith('\n')) {
      line = line.slice(0, -1);
    }
    const nul = line.indexOf('\0');
    if (nul >= 0) {
      if (commands.length === 0) {
        capabilities = line
          .slice(nul + 1)
          .split(' ')
          .filter(Boolean);
      }
      line = line.slice(0, nul);
    }
    if (line.startsWith('shallow ') && commands.length === 0) {
      continue;
    }
    if (line.startsWith('push-cert')) {
      throw new PushProtocolError('signed pushes are not supported');
    }
    const [oldOid, newOid, ref, ...rest] = line.split(' ');
    if (
      rest.length > 0 ||
      !ref ||
      !OID.test(oldOid ?? '') ||
      !OID.test(newOid ?? '')
    ) {
      throw new PushProtocolError(`malformed command "${line}"`);
    }
    commands.push({ oldOid, newOid, ref });
  }
}

/** Whether a command deletes its ref. */
export function deletes(command: PushCommand): boolean {
  return ZERO_OID.test(command.newOid);
}

/**
 * Why a session may not push this command, `null` when it may: only
 * branches of the session (`refs/heads/<branch>`), created, updated or
 * forced, never deleted; no tags or other refs.
 */
export function pushRefusal(
  command: PushCommand,
  sessionBranches: readonly string[],
): string | null {
  if (command.ref.startsWith('refs/tags/')) {
    return 'tags cannot be pushed from a session';
  }
  const branch = command.ref.startsWith('refs/heads/')
    ? command.ref.slice('refs/heads/'.length)
    : null;
  if (branch === null || !sessionBranches.includes(branch)) {
    return sessionBranches.length > 0
      ? `only the session branch (${sessionBranches.join(', ')}) can be pushed`
      : 'this session has no branch it may push';
  }
  if (deletes(command)) {
    return 'the session branch cannot be deleted from a session';
  }
  return null;
}

/** One pkt-line (data plus its 4-digit hex length). */
export function pktLine(data: Buffer | string): Buffer {
  const body = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return Buffer.concat([
    Buffer.from((body.length + 4).toString(16).padStart(4, '0'), 'latin1'),
    body,
  ]);
}

const FLUSH = Buffer.from('0000', 'latin1');
function sideBand(band: 1 | 2, data: Buffer, max: number): Buffer {
  const packets: Buffer[] = [];
  for (let start = 0; start < data.length; start += max) {
    packets.push(
      pktLine(
        Buffer.concat([Buffer.from([band]), data.subarray(start, start + max)]),
      ),
    );
  }
  return Buffer.concat(packets);
}

/**
 * The answer that refuses a whole push: a report status in which every
 * ref fails with its reason (`ng <ref> <reason>`), and the message as
 * `remote:` output, in the side band when the client asked for one. git
 * then prints `! [remote rejected] <ref> (<reason>)` and exits non-zero.
 */
export function refusalReport(
  head: PushRequestHead,
  reasons: Map<string, string>,
  message: string,
): Buffer {
  const report = Buffer.concat([
    pktLine('unpack ok\n'),
    ...head.commands.map((command) =>
      pktLine(
        `ng ${command.ref} ${reasons.get(command.ref) ?? 'refused with the other refs of this push'}\n`,
      ),
    ),
    FLUSH,
  ]);
  const caps = new Set(head.capabilities);
  if (caps.has('side-band-64k') || caps.has('side-band')) {
    // Packets of at most 65520 (side-band-64k) or 1000 bytes, with the
    // length and the band byte.
    const max = caps.has('side-band-64k') ? 65515 : 995;
    return Buffer.concat([
      sideBand(2, Buffer.from(`${message}\n`, 'utf8'), max),
      sideBand(1, report, max),
      FLUSH,
    ]);
  }
  return report;
}
