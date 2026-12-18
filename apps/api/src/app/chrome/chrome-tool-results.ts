import type { ChromeBrowserDto } from '@claude-remote-manager/shared-types';

/**
 * Reading Claude in Chrome's browser tools (Claude Code's built-in MCP
 * server `claude-in-chrome`, bridge connections) from a session's tool
 * calls and results. The formats are Claude Code's (2.1.x), not a
 * documented interface: whatever does not match is ignored.
 */

const PREFIX = 'mcp__claude-in-chrome__';

/** The browser tools the app reads. */
export type ChromeBrowserTool =
  | 'list_connected_browsers'
  | 'select_browser'
  | 'switch_browser';

const TOOLS: ReadonlySet<string> = new Set<ChromeBrowserTool>([
  'list_connected_browsers',
  'select_browser',
  'switch_browser',
]);

/** Longest name or ID the app keeps (the results are not trusted). */
const MAX_FIELD_LENGTH = 200;
/** Most browsers the app keeps of one list. */
const MAX_BROWSERS = 50;

/** The browser tool a tool call's name stands for, else `null`. */
export function chromeBrowserTool(name: string): ChromeBrowserTool | null {
  if (!name.startsWith(PREFIX)) {
    return null;
  }
  const tool = name.slice(PREFIX.length);
  return TOOLS.has(tool) ? (tool as ChromeBrowserTool) : null;
}

/**
 * The browsers of a `list_connected_browsers` result: its first text
 * block is a JSON array (`deviceId`, `name`, `osPlatform`, `inUse`, …);
 * `inUse` is the one the session's actions go to, when settled. `null`
 * when the result is not such a list (e.g. an error text).
 */
export function parseBrowserList(
  content: string,
): { browsers: ChromeBrowserDto[]; inUse: ChromeBrowserDto | null } | null {
  // Text blocks are joined with newlines; the JSON has none.
  const first = content.split('\n', 1)[0]?.trim() ?? '';
  if (!first.startsWith('[')) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(first);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) {
    return null;
  }
  const browsers: ChromeBrowserDto[] = [];
  let inUse: ChromeBrowserDto | null = null;
  for (const entry of parsed.slice(0, MAX_BROWSERS)) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const deviceId = field(record['deviceId']);
    if (!deviceId) {
      continue;
    }
    const browser: ChromeBrowserDto = {
      deviceId,
      name: field(record['name']) ?? deviceId,
      osPlatform: field(record['osPlatform']),
    };
    browsers.push(browser);
    if (record['inUse'] === true) {
      inUse = browser;
    }
  }
  return { browsers, inUse };
}

/**
 * The name in the result of `select_browser` or `switch_browser`
 * (`Selected browser "<name>".`), else `null`.
 */
export function parseSelectedName(content: string): string | null {
  const match = /^Selected browser "(.*)"\.\s*$/s.exec(content.trim());
  return match ? field(match[1]) : null;
}

/** The `deviceId` argument of a `select_browser` call. */
export function selectedDeviceId(input: unknown): string | null {
  return typeof input === 'object' && input !== null
    ? field((input as Record<string, unknown>)['deviceId'])
    : null;
}

function field(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, MAX_FIELD_LENGTH) : null;
}
