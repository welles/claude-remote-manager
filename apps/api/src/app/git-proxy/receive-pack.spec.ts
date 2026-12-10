import {
  parsePushRequest,
  pktLine,
  PushProtocolError,
  pushRefusal,
  refusalReport,
} from './receive-pack';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const ZERO = '0'.repeat(40);

const commands = (...lines: string[]) =>
  Buffer.concat([...lines.map((line) => pktLine(line)), Buffer.from('0000')]);

describe('receive-pack', () => {
  it('reads commands, capabilities and where the pack starts', () => {
    const data = Buffer.concat([
      commands(
        `shallow ${A}\n`,
        `${A} ${B} refs/heads/claude/s\0report-status side-band-64k agent=git/2\n`,
        `${ZERO} ${B} refs/tags/v1\n`,
      ),
      Buffer.from('PACK...'),
    ]);
    const head = parsePushRequest(data);
    expect(head).toEqual({
      commands: [
        { oldOid: A, newOid: B, ref: 'refs/heads/claude/s' },
        { oldOid: ZERO, newOid: B, ref: 'refs/tags/v1' },
      ],
      capabilities: ['report-status', 'side-band-64k', 'agent=git/2'],
      length: data.indexOf('PACK'),
    });
    // Incomplete: wait for more.
    expect(parsePushRequest(data.subarray(0, 10))).toBeNull();
    expect(
      parsePushRequest(data.subarray(0, head?.length ? head.length - 2 : 0)),
    ).toBeNull();
  });

  it("takes git's probe (a lone flush) as a push of nothing", () => {
    expect(parsePushRequest(Buffer.from('0000'))).toEqual({
      commands: [],
      capabilities: [],
      length: 4,
    });
  });

  it('refuses malformed requests and signed pushes', () => {
    for (const data of [
      Buffer.from('zzzz'),
      Buffer.from('0003'),
      commands(`${A} ${B}\n`),
      commands(`${A} nothex refs/heads/x\n`),
      commands(`${A} ${B} refs/heads/x extra\n`),
      commands('push-cert\0report-status\n'),
    ]) {
      expect(() => parsePushRequest(data)).toThrow(PushProtocolError);
    }
  });

  it('lets only session branches through, never deleted', () => {
    const branches = ['claude/s', 'claude/s-2'];
    const command = (ref: string, newOid = B) => ({ oldOid: A, newOid, ref });
    expect(pushRefusal(command('refs/heads/claude/s'), branches)).toBeNull();
    expect(pushRefusal(command('refs/heads/claude/s-2'), branches)).toBeNull();
    expect(pushRefusal(command('refs/heads/main'), branches)).toContain(
      'only the session branch',
    );
    expect(
      pushRefusal(command('refs/heads/claude/s-3'), branches),
    ).not.toBeNull();
    expect(pushRefusal(command('refs/tags/v1'), branches)).toContain('tags');
    expect(pushRefusal(command('refs/notes/x'), branches)).not.toBeNull();
    expect(
      pushRefusal(command('refs/heads/claude/s', ZERO), branches),
    ).toContain('cannot be deleted');
    expect(pushRefusal(command('refs/heads/claude/s'), [])).toContain(
      'no branch',
    );
  });

  it('reports a refusal per ref, in the side band when asked', () => {
    const head = {
      commands: [
        { oldOid: A, newOid: B, ref: 'refs/heads/main' },
        { oldOid: A, newOid: B, ref: 'refs/heads/claude/s' },
      ],
      capabilities: ['report-status'],
      length: 0,
    };
    const reasons = new Map([['refs/heads/main', 'not allowed']]);
    expect(refusalReport(head, reasons, 'Refused.').toString()).toBe(
      '000eunpack ok\n' +
        '0023ng refs/heads/main not allowed\n' +
        '0044ng refs/heads/claude/s refused with the other refs of this push\n' +
        '0000',
    );
    const banded = refusalReport(
      { ...head, capabilities: ['report-status', 'side-band-64k'] },
      reasons,
      'Refused.',
    );
    // Band 2 (message) first, then band 1 (the report), then a flush.
    expect(banded.subarray(4, 5)[0]).toBe(2);
    expect(banded.toString('latin1')).toContain('\u0002Refused.\n');
    expect(banded.toString('latin1')).toContain('\u0001000eunpack ok\n');
    expect(banded.subarray(-4).toString()).toBe('0000');
  });
});
