import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SecretFiles } from './secret-files';

describe('SecretFiles', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crm-secret-files-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('writes private files per process and removes them', async () => {
    const files = new SecretFiles(join(dir, 'root'));
    const path = await files.write('s1', 'API_TOKEN', 'tok-123');
    expect(dirname(dirname(path))).toBe(join(dir, 'root'));
    expect(readFileSync(path, 'utf8')).toBe('tok-123');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    // Again, also in parallel: replaced, no temporary files left.
    await Promise.all([
      files.write('s1', 'API_TOKEN', 'tok-456'),
      files.write('s1', 'API_TOKEN', 'tok-456'),
    ]);
    expect(readFileSync(path, 'utf8')).toBe('tok-456');
    expect(readdirSync(dirname(path))).toEqual(['API_TOKEN']);

    // The next process writes into a new directory, even while the old
    // one is being removed.
    const removal = files.removeSession('s1');
    const next = await files.write('s1', 'API_TOKEN', 'tok-789');
    await removal;
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(next, 'utf8')).toBe('tok-789');

    await files.clear();
    expect(existsSync(join(dir, 'root'))).toBe(false);
  });

  it('leaves nothing behind when the process ends during a write', async () => {
    const files = new SecretFiles(join(dir, 'root'));
    const first = await files.write('s1', 'A', 'one');
    const pending = files.write('s1', 'B', 'two');
    const removal = files.removeSession('s1');
    await expect(pending).rejects.toThrow(/ended meanwhile/);
    await removal;
    expect(existsSync(dirname(first))).toBe(false);
  });

  it('never writes through a link planted at the path', async () => {
    const files = new SecretFiles(join(dir, 'root'));
    const path = await files.write('s1', 'KEY', 'first');
    const target = join(dir, 'target');
    writeFileSync(target, 'untouched');
    rmSync(path);
    symlinkSync(target, path);
    await files.write('s1', 'KEY', 'second');
    expect(readFileSync(target, 'utf8')).toBe('untouched');
    expect(readFileSync(path, 'utf8')).toBe('second');
  });

  it('refuses names that are not one path segment', async () => {
    const files = new SecretFiles(join(dir, 'root'));
    await expect(files.write('s1', '../x', 'v')).rejects.toThrow();
    await expect(files.write('../s', 'X', 'v')).rejects.toThrow();
  });

  it('clears nothing that is not a directory of the app', async () => {
    const link = join(dir, 'link');
    mkdirSync(join(dir, 'other'));
    writeFileSync(join(dir, 'other', 'keep'), 'x');
    symlinkSync(join(dir, 'other'), link);
    await expect(new SecretFiles(link).clear()).rejects.toThrow(
      /not a directory of the app/,
    );
    expect(existsSync(join(dir, 'other', 'keep'))).toBe(true);
    await new SecretFiles(join(dir, 'missing')).clear();
  });
});
