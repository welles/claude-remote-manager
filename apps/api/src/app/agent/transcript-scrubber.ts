import { randomUUID } from 'node:crypto';
import {
  chmod,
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
import type { SecretMasker } from '../secrets/secret-masker';

/** Lines handled before other work of the server gets its turn. */
const LINE_BATCH = 200;

/**
 * What the engines need to find their way in a transcript, next to the
 * fields a masker leaves alone anyway: kept as it is in an entry and in its
 * `message` (Claude Code) or `payload` (Codex).
 */
const KEPT_FIELDS = [
  'uuid',
  'parentUuid',
  'logicalParentUuid',
  'timestamp',
  'version',
  'cwd',
  'role',
  'model',
  'call_id',
];

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** `masked` with the {@link KEPT_FIELDS} of `original`. */
function withKeptFields(original: Json, masked: Json): Json {
  const result = { ...masked };
  for (const field of KEPT_FIELDS) {
    if (field in original) {
      result[field] = original[field];
    }
  }
  return result;
}

/**
 * Empties thinking that was masked: it is signed, so a changed text could
 * be refused when the session is resumed, an omitted one is not.
 */
function withoutChangedThinking(original: unknown, masked: unknown): unknown {
  if (!Array.isArray(original) || !Array.isArray(masked)) {
    return masked;
  }
  return masked.map((block: unknown, index) => {
    const before: unknown = original[index];
    return isObject(block) &&
      isObject(before) &&
      block['type'] === 'thinking' &&
      block['thinking'] !== before['thinking']
      ? { ...block, thinking: '' }
      : block;
  });
}

function scrubEntry(entry: unknown, mask: SecretMasker): unknown {
  const masked = mask(entry);
  if (masked === entry || !isObject(entry) || !isObject(masked)) {
    return masked;
  }
  const result = withKeptFields(entry, masked);
  for (const part of ['message', 'payload']) {
    const before = entry[part];
    const after = masked[part];
    if (isObject(before) && isObject(after)) {
      result[part] = {
        ...withKeptFields(before, after),
        ...('content' in after
          ? {
              content: withoutChangedThinking(
                before['content'],
                after['content'],
              ),
            }
          : {}),
      };
    }
  }
  return result;
}

/** Masks the entries of a JSONL transcript; other lines stay byte for byte. */
export async function scrubJsonLines(
  text: string,
  mask: SecretMasker,
): Promise<string> {
  const lines = text.split('\n');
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
      // Cut off while it was written.
      lines[index] = mask.withoutPartialEnd(mask.text(line));
      continue;
    }
    const scrubbed = scrubEntry(entry, mask);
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
 * transcripts by them). Files that are not UTF-8 text stay as they are.
 */
export async function scrubFile(
  path: string,
  mask: SecretMasker,
): Promise<void> {
  const compressed = path.endsWith('.zst');
  const stored = await readFile(path);
  const content = compressed ? await promisify(zstdDecompress)(stored) : stored;
  const text = content.toString('utf8');
  const lines = /\.jsonl(\.zst)?$/.test(path);
  if (!lines && !Buffer.from(text, 'utf8').equals(content)) {
    return;
  }
  const scrubbed = lines ? await scrubJsonLines(text, mask) : mask.text(text);
  if (scrubbed === text) {
    return;
  }
  const info = await stat(path);
  const next = `${path}.${randomUUID()}.tmp`;
  try {
    const bytes = Buffer.from(scrubbed, 'utf8');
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
 * whose path `matches`; none if it does not exist. Links are not followed:
 * one that matches is an error, as what it points to would stay unmasked.
 */
export async function conversationFiles(
  dir: string,
  depth: number,
  matches: (path: string) => boolean = () => true,
): Promise<string[]> {
  let entries;
  try {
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
    } else if (matches(path)) {
      if (entry.isSymbolicLink()) {
        throw new Error(`${path} is a link`);
      }
      if (entry.isFile()) {
        files.push(path);
      }
    }
  }
  return files;
}
