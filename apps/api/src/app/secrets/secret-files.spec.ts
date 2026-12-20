import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SecretFiles } from './secret-files';

describe('SecretFiles', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crm-secret-files-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('writes private files per session and removes them', async () => {
    const files = new SecretFiles(join(dir, 'root'));
    const path = await files.write('s1', 'API_TOKEN', 'tok-123');
    expect(path).toBe(join(dir, 'root', 's1', 'API_TOKEN'));
    expect(readFileSync(path, 'utf8')).toBe('tok-123');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'root', 's1')).mode & 0o777).toBe(0o700);
    // Again: replaced.
    await files.write('s1', 'API_TOKEN', 'tok-456');
    expect(readFileSync(path, 'utf8')).toBe('tok-456');
    await files.removeSession('s1');
    expect(existsSync(join(dir, 'root', 's1'))).toBe(false);
    await files.write('s2', 'A', 'x');
    await files.clear();
    expect(existsSync(join(dir, 'root'))).toBe(false);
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
});
