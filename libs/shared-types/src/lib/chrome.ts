/**
 * Claude in Chrome: the Chrome browsers (extension instances) connected to
 * a claude.ai account, as the app read them from what Claude Code's
 * browser tools reported in sessions. Information only: the app does not
 * choose a browser.
 */

/** A connected browser, as `list_connected_browsers` lists it. */
export interface ChromeBrowserDto {
  /** The extension's device ID (Claude Code's `select_browser` takes it). */
  deviceId: string;
  /** The display name of the browser. */
  name: string;
  /** e.g. `Windows`, `Linux`; `null` when not reported. */
  osPlatform: string | null;
}

/** What the app knows about the browsers of one account. */
export interface ChromeAccountBrowsersDto {
  accountId: string;
  /**
   * The latest list of connected browsers any session of the account got
   * (empty: none was connected then); `null` while no session listed them.
   */
  list: { browsers: ChromeBrowserDto[]; seenAt: string } | null;
  /**
   * The browser Claude Code remembers as picked last for the account (its
   * state file), `null` when none.
   */
  paired: { deviceId: string; name: string | null } | null;
}

/** Response of `GET /api/chrome`. */
export interface ChromeBrowsersResponse {
  /** Whether Claude Code sessions run with Claude in Chrome here. */
  enabled: boolean;
  accounts: ChromeAccountBrowsersDto[];
}

/**
 * The browser a session's Claude Code uses, as its tool calls showed it
 * (`select_browser`, `switch_browser`, or the one `list_connected_browsers`
 * marked as in use).
 */
export interface SessionChromeBrowserDto {
  /** The account the session's process used then. */
  accountId: string;
  /** `null` when only the name is known (`switch_browser`). */
  deviceId: string | null;
  name: string;
  /** When the session's tools reported it (ISO 8601). */
  at: string;
  /**
   * Whether the session's running process reported it (else a process
   * before used it). Only in session DTOs; absent from older servers.
   */
  current?: boolean;
}

/** Server message: what the app knows about an account's browsers changed. */
export interface ChromeBrowsersChangedMessage {
  type: 'chrome.browsers';
  account: ChromeAccountBrowsersDto;
}
