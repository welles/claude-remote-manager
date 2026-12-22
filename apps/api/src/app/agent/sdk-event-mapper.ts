import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { SessionEventInput } from '@claude-remote-manager/shared-types';
import { diffFromToolResult, FILE_CHANGE_TOOLS } from '../diffs/tool-diffs';
import { isImagePath } from '../shown-files/file-kind';
import type { TranscriptMessage } from './compacted-transcript';

/**
 * An image Claude read (content from Claude Code's structured result) or
 * wrote (the file, to be read), to show in the conversation.
 */
export type SeenImage =
  | {
      kind: 'read';
      toolUseId: string;
      path: string;
      data: Buffer;
    }
  | { kind: 'write'; toolUseId: string; path: string };

/** Tool results longer than this are truncated in events. */
export const MAX_TOOL_RESULT_LENGTH = 8000;

type ContentBlock = { type?: unknown; [key: string]: unknown };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const blocksOf = (content: unknown): ContentBlock[] =>
  Array.isArray(content) ? content.filter(isRecord) : [];

/** Text of a tool result's content (a string or text blocks). */
export function toolResultText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  return blocksOf(content)
    .map((block) =>
      block.type === 'text' && typeof block['text'] === 'string'
        ? block['text']
        : `[${String(block.type ?? 'unknown')} content]`,
    )
    .join('\n');
}

function truncate(text: string): { content: string; truncated: boolean } {
  return text.length > MAX_TOOL_RESULT_LENGTH
    ? { content: text.slice(0, MAX_TOOL_RESULT_LENGTH), truncated: true }
    : { content: text, truncated: false };
}

/** Events for the content blocks of an assistant message. */
export function assistantContentEvents(
  messageId: string,
  content: unknown,
  parentToolUseId: string | null,
  nextTextBlockIndex: () => number | null = () => null,
): SessionEventInput[] {
  const events: SessionEventInput[] = [];
  for (const block of blocksOf(content)) {
    if (block.type === 'text' && typeof block['text'] === 'string') {
      events.push({
        type: 'assistant.text',
        messageId,
        blockIndex: nextTextBlockIndex(),
        text: block['text'],
        parentToolUseId,
      });
    } else if (
      (block.type === 'tool_use' ||
        block.type === 'server_tool_use' ||
        block.type === 'mcp_tool_use') &&
      typeof block['id'] === 'string'
    ) {
      events.push({
        type: 'tool.call',
        messageId,
        toolUseId: block['id'],
        name: String(block['name'] ?? 'unknown'),
        input: block['input'] ?? null,
        parentToolUseId,
      });
    }
  }
  return events;
}

/**
 * Prefixes of user-role text that Claude Code adds itself (command output,
 * reminders, interruption markers) rather than the user typing it.
 */
const GENERATED_USER_TEXT = /^\s*(<[a-z-]+>|\[Request interrupted)/;

const COMMAND_NAME = /<command-name>([^<]*)<\/command-name>/;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;

/**
 * What the user typed for a slash command: Claude Code keeps it in the
 * transcript as `<command-message>…<command-name>/name</command-name>
 * <command-args>args</command-args>`, not as typed. `null` for other text.
 */
export function typedSlashCommand(text: string): string | null {
  const name = COMMAND_NAME.exec(text)?.[1]?.trim();
  if (!name || !name.startsWith('/')) {
    return null;
  }
  const args = COMMAND_ARGS.exec(text)?.[1]?.trim() ?? '';
  return args ? `${name} ${args}` : name;
}

/** How the message with a compaction's summary starts. */
const SUMMARY_START = 'This session is being continued from a previous';

/** A compaction's summary without the reminders for Claude in it. */
function compactSummary(content: unknown): string | null {
  const text =
    typeof content === 'string'
      ? content
      : blocksOf(content)
          .map((block) =>
            block.type === 'text' && typeof block['text'] === 'string'
              ? block['text']
              : '',
          )
          .join('\n');
  return (
    text
      .replace(/<system-reminder>[\s\S]*?<\/system-reminder>\n?/g, '')
      .trim() || null
  );
}

/**
 * Events for the content of a user-role message: tool results, and, when
 * `includeText` is set (history from a transcript), the user's text.
 */
export function userContentEvents(
  id: string,
  content: unknown,
  parentToolUseId: string | null,
  includeText: boolean,
): SessionEventInput[] {
  const events: SessionEventInput[] = [];
  const texts: string[] = typeof content === 'string' ? [content] : [];
  let images = 0;
  for (const block of blocksOf(content)) {
    if (
      block.type === 'tool_result' &&
      typeof block['tool_use_id'] === 'string'
    ) {
      events.push({
        type: 'tool.result',
        toolUseId: block['tool_use_id'],
        isError: block['is_error'] === true,
        ...truncate(toolResultText(block['content'])),
        parentToolUseId,
      });
    } else if (block.type === 'text' && typeof block['text'] === 'string') {
      texts.push(block['text']);
    } else if (block.type === 'image') {
      images++;
    }
  }
  if (includeText && parentToolUseId === null) {
    // Interruptions are shown through the stored turn result instead.
    const typed = texts
      // Only Claude Code's own entries (starting with a tag), never text
      // the user typed that happens to contain such a tag.
      .map((text) =>
        GENERATED_USER_TEXT.test(text)
          ? (typedSlashCommand(text) ?? text)
          : text,
      )
      .filter((text) => !GENERATED_USER_TEXT.test(text) && text.trim());
    for (const text of typed) {
      events.push({ type: 'user.message', id, text });
    }
    if (typed.length === 0 && images > 0) {
      // A message of images only (the images come from the app's store).
      events.push({ type: 'user.message', id, text: '' });
    }
  }
  return events;
}

/**
 * Maps the messages of one running Claude Code process to session events.
 * Keeps the state needed to tie streamed text deltas to the complete text
 * blocks that follow them. Result, init and rate limit messages are handled
 * by the session itself; they need more than a mapping.
 */
export class SdkEventMapper {
  /** Current streamed message ID per thread (main thread: `''`). */
  private readonly streamingMessage = new Map<string, string>();
  /** Indices of streamed text blocks not yet completed, per message ID. */
  private readonly pendingTextBlocks = new Map<string, number[]>();
  /** File tool calls (changes, reads) waiting for their result. */
  private readonly fileCalls = new Map<
    string,
    { name: string; input: unknown }
  >();
  private images: SeenImage[] = [];
  /** The last compaction, until its summary came (the next message). */
  private compaction: Extract<
    SessionEventInput,
    { type: 'conversation.compacted' }
  > | null = null;

  /** Images read or written in the messages mapped since the last call. */
  takeImages(): SeenImage[] {
    const images = this.images;
    this.images = [];
    return images;
  }

  map(message: SDKMessage): SessionEventInput[] {
    switch (message.type) {
      case 'stream_event':
        return this.mapStreamEvent(message);
      case 'assistant': {
        const { id, content } = message.message;
        const events = assistantContentEvents(
          id,
          content,
          message.parent_tool_use_id,
          () => this.pendingTextBlocks.get(id)?.shift() ?? null,
        );
        if (message.error) {
          events.push({
            type: 'notice',
            level: 'warning',
            text: `API error: ${message.error}`,
          });
        }
        for (const event of events) {
          if (
            event.type === 'tool.call' &&
            (FILE_CHANGE_TOOLS.has(event.name) || event.name === 'Read')
          ) {
            this.fileCalls.set(event.toolUseId, {
              name: event.name,
              input: event.input,
            });
          }
        }
        return events;
      }
      case 'user': {
        const compaction = this.compaction;
        if (compaction && message.parent_tool_use_id === null) {
          this.compaction = null;
          const summary = compactSummary(message.message.content);
          if (summary?.startsWith(SUMMARY_START)) {
            return [{ ...compaction, summary }];
          }
        }
        const events = userContentEvents(
          message.uuid ?? '',
          message.message.content,
          message.parent_tool_use_id,
          false,
        );
        return [...events, ...this.toolDiffs(events, message.tool_use_result)];
      }
      case 'system':
        return this.mapSystem(message);
      case 'prompt_suggestion':
        return message.suggestion.trim()
          ? [{ type: 'prompt.suggestion', text: message.suggestion.trim() }]
          : [];
      default:
        return [];
    }
  }

  /**
   * Diffs of file changes whose results are in `events`, from Claude Code's
   * structured result (`tool_use_result`: one per user message, the result
   * of its tool call).
   */
  private toolDiffs(
    events: SessionEventInput[],
    structured: unknown,
  ): SessionEventInput[] {
    const diffs: SessionEventInput[] = [];
    for (const event of events) {
      if (event.type !== 'tool.result') {
        continue;
      }
      const call = this.fileCalls.get(event.toolUseId);
      if (!call) {
        continue;
      }
      this.fileCalls.delete(event.toolUseId);
      this.noteImage(event.toolUseId, event.isError, call, structured);
      if (call.name === 'Read') {
        continue;
      }
      const diff = event.isError
        ? null
        : diffFromToolResult(call.name, call.input, structured);
      if (diff) {
        diffs.push({
          type: 'tool.diff',
          toolUseId: event.toolUseId,
          diff,
          source: 'result',
          parentToolUseId: event.parentToolUseId,
        });
      }
    }
    return diffs;
  }

  /** Notes an image Claude read or wrote. */
  private noteImage(
    toolUseId: string,
    isError: boolean,
    call: { name: string; input: unknown },
    structured: unknown,
  ): void {
    const input = (call.input ?? {}) as Record<string, unknown>;
    const path =
      typeof input['file_path'] === 'string' ? input['file_path'] : null;
    if (isError || !path) {
      return;
    }
    if (call.name === 'Write' && isImagePath(path)) {
      this.images.push({ kind: 'write', toolUseId, path });
      return;
    }
    const result = (structured ?? {}) as {
      type?: unknown;
      file?: { base64?: unknown };
    };
    if (
      call.name === 'Read' &&
      result.type === 'image' &&
      typeof result.file?.base64 === 'string'
    ) {
      this.images.push({
        kind: 'read',
        toolUseId,
        path,
        data: Buffer.from(result.file.base64, 'base64'),
      });
    }
  }

  private mapStreamEvent(
    message: Extract<SDKMessage, { type: 'stream_event' }>,
  ): SessionEventInput[] {
    const thread = message.parent_tool_use_id ?? '';
    const event = message.event;
    switch (event.type) {
      case 'message_start':
        this.streamingMessage.set(thread, event.message.id);
        return [];
      case 'content_block_start': {
        const messageId = this.streamingMessage.get(thread);
        if (messageId && event.content_block.type === 'text') {
          const pending = this.pendingTextBlocks.get(messageId) ?? [];
          pending.push(event.index);
          this.pendingTextBlocks.set(messageId, pending);
        }
        return [];
      }
      case 'content_block_delta': {
        const messageId = this.streamingMessage.get(thread);
        if (!messageId || event.delta.type !== 'text_delta') {
          return [];
        }
        return [
          {
            type: 'assistant.delta',
            messageId,
            blockIndex: event.index,
            text: event.delta.text,
            parentToolUseId: message.parent_tool_use_id,
          },
        ];
      }
      default:
        return [];
    }
  }

  private mapSystem(
    message: Extract<SDKMessage, { type: 'system' }>,
  ): SessionEventInput[] {
    switch (message.subtype) {
      case 'api_retry':
        return [
          {
            type: 'notice',
            level: 'warning',
            text: `API request failed (${message.error_status ?? message.error}), retrying (attempt ${message.attempt} of ${message.max_retries}).`,
          },
        ];
      case 'compact_boundary':
        this.compaction = {
          type: 'conversation.compacted',
          id: message.uuid,
          trigger: message.compact_metadata.trigger,
          preTokens: message.compact_metadata.pre_tokens,
          summary: null,
        };
        return [this.compaction];
      case 'permission_denied':
        return [
          {
            type: 'permission.denied',
            toolUseId: message.tool_use_id,
            toolName: message.tool_name,
            input: null,
            message: message.message,
            reason: 'rule',
          },
        ];
      default:
        return [];
    }
  }
}

/** The events of one transcript entry. */
export interface TranscriptEntry {
  /** UUID of the transcript entry (the client's ID for user messages). */
  uuid: string;
  /** Whether the entry is a message the user typed. */
  isUserMessage: boolean;
  events: SessionEventInput[];
}

/** Events of a stored transcript, per entry (session history). */
export function transcriptEntries(
  messages: TranscriptMessage[],
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const message of messages) {
    if (!isRecord(message.message)) {
      continue;
    }
    const content = message.message['content'];
    let events: SessionEventInput[] = [];
    if (message.type === 'assistant') {
      const id =
        typeof message.message['id'] === 'string'
          ? message.message['id']
          : message.uuid;
      events = assistantContentEvents(id, content, message.parent_tool_use_id);
    } else if (message.type === 'user' && message.isCompactSummary) {
      events = [
        {
          type: 'conversation.compacted',
          id: message.uuid,
          trigger: message.compaction?.trigger ?? null,
          preTokens: message.compaction?.preTokens ?? null,
          summary: compactSummary(content),
        },
      ];
    } else if (message.type === 'user') {
      events = userContentEvents(
        message.uuid,
        content,
        message.parent_tool_use_id,
        true,
      );
    }
    entries.push({
      uuid: message.uuid,
      isUserMessage: events.some((event) => event.type === 'user.message'),
      events,
    });
  }
  return entries;
}
