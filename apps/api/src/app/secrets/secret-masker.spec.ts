import {
  maskedStrings,
  MASK,
  NO_MASKING,
  secretMasker,
  StreamMasker,
} from './secret-masker';
import { maskEvent } from '../sessions/sessions.service';

describe('secret masking', () => {
  it('masks variable values of at least six characters', () => {
    const strings = maskedStrings([
      { kind: 'variable', value: 'sk-123456' },
      { kind: 'variable', value: 'short' },
    ]);
    expect(strings).toEqual(['sk-123456']);
  });

  it('masks the values of secret files, not their ordinary lines', () => {
    const pem =
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n';
    const json = JSON.stringify(
      { type: 'service_account', private_key: pem, client_email: 'bot@x.iam' },
      null,
      2,
    );
    const strings = maskedStrings([
      { kind: 'file', value: json },
      {
        kind: 'file',
        value:
          '#!/bin/bash\napiVersion: v1\ntoken: abcdef-ghij\nPASSWORD="hunter2-x"\n',
      },
    ]);
    expect(strings).toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASC');
    expect(strings).toContain(pem.trim());
    expect(strings).toContain('abcdef-ghij');
    expect(strings).toContain('hunter2-x');
    expect(strings).not.toContain('#!/bin/bash');
    expect(strings).not.toContain('apiVersion: v1');
    expect(strings).not.toContain('-----BEGIN PRIVATE KEY-----');
  });

  it('masks recursively, skips structural fields and keeps unchanged values identical', () => {
    const mask = secretMasker(['sk-123456', 'sk-123456789']);
    const event = {
      type: 'tool.result',
      toolUseId: 'sk-123456',
      output: 'token=sk-123456789 and sk-123456',
      nested: [{ text: 'none' }],
      count: 3,
    };
    const masked = mask(event);
    expect(masked.output).toBe(`token=${MASK} and ${MASK}`);
    expect(masked.toolUseId).toBe('sk-123456');
    expect(masked.nested).toBe(event.nested);
    const clean = { type: 'x', text: 'nothing secret' };
    expect(mask(clean)).toBe(clean);
    expect(mask.text('a.b sk-123456')).toBe(`a.b ${MASK}`);
    expect(mask.longest).toBe(12);
  });

  it('masks nothing without secrets', () => {
    expect(secretMasker([])).toBe(NO_MASKING);
  });

  it('masks no ordinary values of content the agent handed over', () => {
    const token = 'c2VjcmV0LXRva2Vu';
    const env = `NODE_ENV=production\nREGION=eu-central-1\nTOKEN=${token}\n`;
    const mask = secretMasker(maskedStrings([{ kind: 'content', value: env }]));
    const text = `production in eu-central-1 with ${token}`;
    expect(mask(text)).toBe('production in eu-central-1 with ***');
    expect(mask(`File: ${env}`)).toBe('File: ***\n');
    // A single line is the value itself.
    expect(maskedStrings([{ kind: 'content', value: 'short-pw\n' }])).toContain(
      'short-pw',
    );
  });

  it('drops only the start of a secret a truncated result ends with, once', () => {
    const result = (content: string) =>
      ({ type: 'tool.result', content, truncated: true }) as never;
    const first = secretMasker(['first-secret']);
    const both = secretMasker(['first-secret', 'second-one']);
    const cut = maskEvent(first, result('has first-secret, then second-o'));
    expect(cut).toMatchObject({ content: 'has ***, then second-o' });
    const again = maskEvent(both, cut);
    expect(again).toMatchObject({ content: 'has ***, then ' });
    // The same object: nothing changed (see SessionLog.rewrite).
    expect(maskEvent(both, again)).toBe(again);
    // Cutting the end of a complete secret does not leave its start.
    const nested = secretMasker(['token-abc', 'c-other-secret']);
    expect(maskEvent(nested, result('a token-abc'))).toMatchObject({
      content: 'a ',
    });
  });

  it('goes on with a stream when a secret is added', () => {
    const before = secretMasker(['first-secret']);
    const after = secretMasker(['first-secret', 'second-one']);
    const stream = new StreamMasker();
    let sent = stream.push('d', 'The second-one is out already, ', before);
    expect(sent).toContain('second-one');
    stream.rebase(after);
    sent += stream.push('d', 'and the text goes on ', after);
    sent += stream.flush('d', after);
    expect(sent).toBe('The second-one is out already, and the text goes on ');
  });

  it('masks a secret split across streamed pieces', () => {
    const mask = secretMasker(['sk-123456']);
    const stream = new StreamMasker();
    const pieces = ['The key ', 'is sk-12', '3456 and', ' more text here'];
    const sent = pieces
      .map((piece) => stream.push('m:0', piece, mask))
      .join('');
    expect(sent).not.toContain('sk-12');
    expect(sent).toContain(`is ${MASK} and`);
    expect(`The key is ${MASK} and more text here`.startsWith(sent)).toBe(true);
    // What was held back comes with the end of the stream.
    const rest = stream.flush('m:0', mask);
    expect(sent + rest).toBe(`The key is ${MASK} and more text here`);
    expect(stream.flush('m:0', mask)).toBe('');
    // A whole secret file does not hold back streamed text by its length.
    const file = `${'{"a": "x",\n'.repeat(200)}"private_key": "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"}`;
    const fileMask = secretMasker(
      maskedStrings([{ kind: 'file', value: file }]),
    );
    expect(fileMask.longest).toBeLessThan(40);
    expect(
      new StreamMasker().push('f', 'x'.repeat(100), fileMask),
    ).toHaveLength(100 - (fileMask.longest - 1));
    // A long single-line secret is held back whole.
    const long = 'k'.repeat(6000);
    const longMask = secretMasker(
      maskedStrings([{ kind: 'variable', value: long }]),
    );
    expect(longMask.longest).toBe(6000);
    const longStream = new StreamMasker();
    const streamed = [long.slice(0, 5000), long.slice(5000), ' end']
      .map((piece) => longStream.push('l', piece, longMask))
      .join('');
    expect(streamed + longStream.flush('l', longMask)).toBe(`${MASK} end`);
    expect(streamed).not.toContain('k');
    // A multi-line variable is masked like a file.
    expect(
      maskedStrings([
        {
          kind: 'variable',
          value:
            '-----BEGIN KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END KEY-----',
        },
      ]),
    ).toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASC');
    // Without secrets pieces pass as they are.
    expect(new StreamMasker().push('m:0', 'abc', NO_MASKING)).toBe('abc');
  });

  it('keeps the drafts a clear does not match', () => {
    const mask = secretMasker(['sk-123456']);
    const stream = new StreamMasker();
    stream.push('m:0', 'text sk-12', mask);
    stream.push('setup::app', 'out sk-12', mask);
    // The process ended: its drafts go, a running setup script's stay.
    stream.clear((key) => !key.startsWith('setup:'));
    const rest = stream.push('setup::app', '3456 more output here', mask);
    const sent = `${rest}${stream.flush('setup::app', mask)}`;
    expect(sent).not.toContain('3456');
    expect(sent).toContain(`${MASK} more output here`);
    expect(stream.flush('m:0', mask)).toBe('');
  });
});
