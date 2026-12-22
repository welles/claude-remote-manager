import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type {
  SessionMessage,
  SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';
import type { loadAgentSdk } from './sdk-agent-runner';

type Sdk = Pick<Awaited<ReturnType<typeof loadAgentSdk>>, 'getSessionMessages'>;

/** What Claude Code notes about a compaction. */
export interface Compaction {
  trigger: 'manual' | 'auto' | null;
  /** Size of the conversation before it. */
  preTokens: number | null;
}

/**
 * A message of a transcript. The SDK marks the summary a compaction leaves
 * (`isCompactSummary`, not in its types); `compaction` is added here.
 */
export type TranscriptMessage = SessionMessage & {
  isCompactSummary?: boolean;
  compaction?: Compaction;
};

const isBoundary = (entry: SessionStoreEntry): boolean =>
  entry.type === 'system' && entry['subtype'] === 'compact_boundary';

function compactionOf(boundary: SessionStoreEntry): Compaction {
  const metadata = (boundary['compactMetadata'] ?? {}) as Record<
    string,
    unknown
  >;
  const { trigger, preTokens } = metadata;
  return {
    trigger: trigger === 'manual' || trigger === 'auto' ? trigger : null,
    preTokens: typeof preTokens === 'number' ? preTokens : null,
  };
}

/**
 * Positions of the entries a compaction kept besides its summary, in order:
 * those it lists, or (without a list) from the last one back to the first.
 */
function keptBy(
  boundary: number,
  entries: SessionStoreEntry[],
  positions: Map<string, number>,
): number[] {
  const { preservedMessages, preservedSegment } = (entries[boundary][
    'compactMetadata'
  ] ?? {}) as {
    preservedMessages?: { uuids?: unknown; allUuids?: unknown };
    preservedSegment?: { headUuid?: unknown; tailUuid?: unknown };
  };
  const kept = new Set<number>();
  const add = (uuid: unknown): number | undefined => {
    const position = typeof uuid === 'string' ? positions.get(uuid) : undefined;
    if (position === undefined || position >= boundary || kept.has(position)) {
      return undefined;
    }
    kept.add(position);
    return position;
  };
  if (preservedMessages) {
    for (const list of [preservedMessages.uuids, preservedMessages.allUuids]) {
      (Array.isArray(list) ? (list as unknown[]) : []).forEach(add);
    }
  } else if (preservedSegment) {
    let uuid = preservedSegment.tailUuid;
    for (;;) {
      const position = add(uuid);
      if (position === undefined || uuid === preservedSegment.headUuid) {
        break;
      }
      uuid = entries[position]['parentUuid'];
    }
  }
  return [...kept].sort((one, other) => one - other);
}

/** Lines parsed before other work of the server gets its turn. */
const PARSE_BATCH = 500;

/** The entries of a transcript file; a line cut off while writing is skipped. */
async function parseEntries(text: string): Promise<SessionStoreEntry[]> {
  const entries: SessionStoreEntry[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    if (index % PARSE_BATCH === PARSE_BATCH - 1) {
      await setImmediate();
    }
    if (!line.trim()) {
      continue;
    }
    try {
      entries.push(JSON.parse(line) as SessionStoreEntry);
    } catch {
      // The last line of a transcript being written.
    }
  }
  return entries;
}

/** The transcript files of a session, in any project folder. */
async function transcriptFiles(
  configDir: string,
  sdkSessionId: string,
): Promise<string[]> {
  if (!/^[\w-]+$/.test(sdkSessionId)) {
    return [];
  }
  const projects = join(configDir, 'projects');
  const folders = await readdir(projects);
  const files = await Promise.all(
    folders.map(async (folder) =>
      (
        await readdir(join(projects, folder)).catch((): string[] => [])
      ).includes(`${sdkSessionId}.jsonl`)
        ? [join(projects, folder, `${sdkSessionId}.jsonl`)]
        : [],
    ),
  );
  return files.flat();
}

/**
 * The whole conversation of a compacted session. `getSessionMessages`
 * returns only what Claude still has: the last compaction's summary, the
 * few messages it kept, and what followed. The transcript file has the rest.
 * The SDK reads each part between two compactions (through its
 * `sessionStore` option, which takes the entries), from the compaction it
 * starts with and the messages that one kept; given several compactions at
 * once, it can miss a summary. A message in several parts (kept by a
 * compaction) stays where it was first.
 *
 * `messages` is what the SDK returned for the session. It is returned
 * unchanged when the session was never compacted or the file does not have
 * it; errors are the caller's to handle.
 */
export async function withCompactedMessages(
  sdk: Sdk,
  messages: TranscriptMessage[],
  sdkSessionId: string,
  configDir: string,
): Promise<TranscriptMessage[]> {
  if (!messages.some((message) => message.isCompactSummary)) {
    return messages;
  }
  for (const file of await transcriptFiles(configDir, sdkSessionId)) {
    const entries = await parseEntries(await readFile(file, 'utf8'));
    const positions = new Map(
      entries.flatMap((entry, index): [string, number][] =>
        entry.uuid ? [[entry.uuid, index]] : [],
      ),
    );
    if (!messages.every((message) => positions.has(message.uuid))) {
      // Another transcript of this ID (or written to meanwhile).
      continue;
    }
    const boundaries = entries.flatMap((entry, index) =>
      isBoundary(entry) ? [index] : [],
    );
    const seen = new Set<string>();
    const all: TranscriptMessage[] = [];
    const add = (part: TranscriptMessage[]) => {
      for (const message of part) {
        if (seen.has(message.uuid)) {
          continue;
        }
        seen.add(message.uuid);
        const position = positions.get(message.uuid) ?? 0;
        const boundary = message.isCompactSummary
          ? boundaries.findLast((index) => index < position)
          : undefined;
        all.push(
          boundary === undefined
            ? message
            : { ...message, compaction: compactionOf(entries[boundary]) },
        );
      }
    };
    for (const [index, boundary] of boundaries.entries()) {
      const previous = boundaries[index - 1] ?? 0;
      const kept = index > 0 ? keptBy(previous, entries, positions) : [];
      const part = [
        ...kept.map((position) => entries[position]),
        ...entries.slice(previous, boundary),
      ];
      // Other sessions go on between the parts of a long transcript.
      await setImmediate();
      add(
        await sdk.getSessionMessages(sdkSessionId, {
          dir: configDir,
          sessionStore: {
            append: () => Promise.resolve(),
            load: () => Promise.resolve(part),
          },
        }),
      );
    }
    add(messages);
    return all;
  }
  return messages;
}
