import { randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { promisify } from 'node:util';
import { zstdCompress, zstdDecompress } from 'node:zlib';
import { maskEverything, type SecretMasker } from '../secrets/secret-masker';

/** Lines handled before other work of the server gets its turn. */
const LINE_BATCH = 200;

/**
 * What the engines need to find their way in a transcript, written by them:
 * kept as it is in an entry, in its `message` (Claude Code) or `payload`
 * (Codex) and in the blocks of a `content`. Everything else is masked,
 * whatever its name: tools choose the fields of their inputs and results.
 */
const KEPT_FIELDS = [
  'type',
  'subtype',
  'id',
  'uuid',
  'parentUuid',
  'logicalParentUuid',
  'sessionId',
  'timestamp',
  'version',
  'cwd',
  'role',
  'model',
  'status',
  'call_id',
  'tool_use_id',
];

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** An object of the engine's format: see {@link KEPT_FIELDS}. */
function scrubEngineObject(original: Json, mask: SecretMasker): Json {
  const entries = Object.entries(original);
  const next = entries.map(([key, value]): [string, unknown] => {
    if (KEPT_FIELDS.includes(key)) {
      return [key, value];
    }
    if ((key === 'message' || key === 'payload') && isObject(value)) {
      return [key, scrubEngineObject(value, mask)];
    }
    if (key === 'content' && Array.isArray(value)) {
      return [key, scrubBlocks(value, mask)];
    }
    const masked = maskEverything(value, mask);
    // Thinking is signed: a changed text could be refused when the session
    // is resumed, an omitted one is not.
    return key === 'thinking' && masked !== value
      ? [key, '']
      : [mask.text(key), masked];
  });
  return next.some(
    ([key, value], index) =>
      key !== entries[index][0] || value !== entries[index][1],
  )
    ? Object.fromEntries(next)
    : original;
}

function scrubBlocks(blocks: unknown[], mask: SecretMasker): unknown[] {
  const next = blocks.map((block) =>
    isObject(block)
      ? scrubEngineObject(block, mask)
      : maskEverything(block, mask),
  );
  return next.some((block, index) => block !== blocks[index]) ? next : blocks;
}

/** Masks the entries of a JSONL transcript; other lines stay byte for byte. */
export async function scrubJsonLines(
  text: string,
  mask: SecretMasker,
): Promise<string> {
  const lines = text.split('\n');
  const last = lines.findLastIndex((line) => line.trim());
  for (const [index, line] of lines.entries()) {
    if (index % LINE_BATCH === LINE_BATCH - 1) {
      await setImmediate();
    }
    if (!line.trim()) {
      continue;
    }
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      // The last one was cut off while it was written, maybe in a value.
      const masked = mask.text(line);
      lines[index] = index === last ? mask.withoutPartialEnd(masked) : masked;
      continue;
    }
    const scrubbed = isObject(entry)
      ? scrubEngineObject(entry, mask)
      : maskEverything(entry, mask);
    if (scrubbed !== entry) {
      lines[index] = JSON.stringify(scrubbed);
    }
  }
  return lines.join('\n');
}

/**
 * Masks a file of an engine's conversation (`.jsonl`, also compressed as
 * `.jsonl.zst`; anything else as text). Written to a new file that then
 * replaces the old one, with its mode and times (Claude Code removes old
 * transcripts by them). In files that are not UTF-8 text the bytes of the
 * values are replaced (see `SecretsService.scrubber`), the rest stays.
 */
export async function scrubFile(
  path: string,
  mask: SecretMasker,
): Promise<void> {
  const compressed = path.endsWith('.jsonl.zst');
  const stored = await readFile(path);
  const content = compressed ? await promisify(zstdDecompress)(stored) : stored;
  const lines = /\.jsonl(\.zst)?$/.test(path);
  const utf8 = content.toString('utf8');
  // Latin-1 keeps every byte as one character.
  const encoding = Buffer.from(utf8, 'utf8').equals(content)
    ? 'utf8'
    : 'latin1';
  const text = encoding === 'utf8' ? utf8 : content.toString(encoding);
  const scrubbed = lines ? await scrubJsonLines(text, mask) : mask.text(text);
  if (scrubbed === text) {
    return;
  }
  const info = await stat(path);
  const next = `${path}.${randomUUID()}.tmp`;
  try {
    const bytes = Buffer.from(scrubbed, encoding);
    await writeFile(
      next,
      compressed ? await promisify(zstdCompress)(bytes) : bytes,
      { flag: 'wx', mode: 0o600 },
    );
    await chmod(next, info.mode & 0o777);
    await utimes(next, info.atime, info.mtime);
    await rename(next, path);
  } catch (error) {
    await rm(next, { force: true });
    throw error;
  }
}

/**
 * The regular files below a directory (up to `depth` directories down)
 * whose path `matches` (default: all); none if it does not exist. Links are
 * not followed: one that `matches` is an error, as a conversation it points
 * to would stay unmasked; without `matches` they are left out (`dir` itself
 * too), as what they point to is not the engine's.
 */
export async function conversationFiles(
  dir: string,
  depth: number,
  matches?: (path: string) => boolean,
): Promise<string[]> {
  let entries;
  try {
    if (!matches && (await lstat(dir)).isSymbolicLink()) {
      return [];
    }
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as { code: string }).code)) {
      return [];
    }
    throw error;
  }
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0) {
        files.push(...(await conversationFiles(path, depth - 1, matches)));
      }
    } else if (!matches || matches(path)) {
      if (matches && entry.isSymbolicLink()) {
        throw new Error(`${path} is a link`);
      }
      if (entry.isFile()) {
        files.push(path);
      }
    }
  }
  return files;
}
