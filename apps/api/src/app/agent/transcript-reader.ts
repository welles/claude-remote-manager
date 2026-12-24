import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import type { AgentHistoryEntry } from './agent-events';
import { claudeHistory } from './claude-events';
import type { SecretMasker } from '../secrets/secret-masker';
import {
  withCompactedMessages,
  type TranscriptMessage,
} from './compacted-transcript';
import { loadAgentSdk } from './sdk-agent-runner';
import { conversationFiles, scrubFile } from './transcript-scrubber';

/** Directories below a session's own one (`subagents`, `tool-results`, …). */
const SESSION_DIRECTORY_DEPTH = 8;

/** Reads the conversation of a Claude Code session from its transcript. */
export abstract class TranscriptReader {
  /**
   * Messages of the session in order; empty if the transcript does not
   * exist. `cwd` is the directory Claude Code started the session in,
   * which selects the project folder the transcript lives in; with
   * `anywhere` (the working directory was switched), all project folders
   * are searched when it is not there. Includes what the engine compacted
   * away where it can be read.
   */
  abstract read(
    sdkSessionId: string,
    cwd: string,
    anywhere?: boolean,
  ): Promise<AgentHistoryEntry[]>;

  /** Whether Claude Code has a transcript for this session ID. */
  abstract exists(
    sdkSessionId: string,
    cwd: string,
    anywhere?: boolean,
  ): Promise<boolean>;

  /**
   * Size and modification time of the transcript, to tell whether it
   * changed; `null` if there is none.
   */
  abstract stamp(
    sdkSessionId: string,
    cwd: string,
    anywhere?: boolean,
  ): Promise<string | null>;

  /**
   * Removes the engine's conversation of a deleted session, where the
   * engine keeps it outside the session's directories and the app's own
   * cleanup (Claude Code's transcripts are removed with the session's data
   * already, so its reader has none).
   */
  remove?(engineSessionId: string): Promise<void>;

  /**
   * Replaces what `mask` masks in the engine's own files of a conversation,
   * for good. Only while no process has the session open. Rejects when a
   * file could not be rewritten; again changes nothing more.
   */
  abstract scrub(engineSessionId: string, mask: SecretMasker): Promise<void>;
}

@Injectable()
export class SdkTranscriptReader implements TranscriptReader {
  private readonly logger = new Logger('Transcripts');

  async read(
    sdkSessionId: string,
    cwd: string,
    anywhere = false,
  ): Promise<AgentHistoryEntry[]> {
    const sdk = await loadAgentSdk();
    const messages = await sdk.getSessionMessages(sdkSessionId, { dir: cwd });
    if (
      messages.length > 0 ||
      !anywhere ||
      (await this.info(sdkSessionId, cwd))
    ) {
      return this.history(sdkSessionId, messages);
    }
    return this.history(
      sdkSessionId,
      await sdk.getSessionMessages(sdkSessionId),
    );
  }

  /** With the messages before a compaction; without them if that fails. */
  private async history(
    sdkSessionId: string,
    messages: TranscriptMessage[],
  ): Promise<AgentHistoryEntry[]> {
    try {
      messages = await withCompactedMessages(
        await loadAgentSdk(),
        messages,
        sdkSessionId,
        this.configDir(),
      );
    } catch (error) {
      this.logger.warn(
        `The conversation of ${sdkSessionId} before its compaction could not be read: ${String(error)}`,
      );
    }
    return claudeHistory(messages);
  }

  async exists(
    sdkSessionId: string,
    cwd: string,
    anywhere = false,
  ): Promise<boolean> {
    return (await this.find(sdkSessionId, cwd, anywhere)) !== undefined;
  }

  async stamp(
    sdkSessionId: string,
    cwd: string,
    anywhere = false,
  ): Promise<string | null> {
    const info = await this.find(sdkSessionId, cwd, anywhere);
    return info ? `${info.fileSize ?? '?'}@${info.lastModified}` : null;
  }

  /**
   * The transcript in every project folder, and what Claude Code keeps next
   * to it (`<id>/`: transcripts of subagents, long tool results), its task
   * list and session environment. Not `file-history`: copies of files.
   */
  async scrub(sdkSessionId: string, mask: SecretMasker): Promise<void> {
    const configDir = this.configDir();
    const projects = join(configDir, 'projects');
    const files = await conversationFiles(projects, 1, (path) =>
      path.endsWith(`/${sdkSessionId}.jsonl`),
    );
    for (const folder of [
      ...(await projectFolders(projects)),
      join(configDir, 'tasks'),
      join(configDir, 'session-env'),
    ]) {
      files.push(
        ...(await conversationFiles(
          join(folder, sdkSessionId),
          SESSION_DIRECTORY_DEPTH,
        )),
      );
    }
    for (const file of files) {
      await scrubFile(file, mask);
    }
  }

  /** As the SDK reads it (all accounts share the main directory's). */
  private configDir(): string {
    return process.env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude');
  }

  private async info(sdkSessionId: string, cwd?: string) {
    const sdk = await loadAgentSdk();
    return sdk.getSessionInfo(sdkSessionId, cwd ? { dir: cwd } : undefined);
  }

  /** The transcript in `cwd`'s project folder, else (`anywhere`) in any. */
  private async find(sdkSessionId: string, cwd: string, anywhere: boolean) {
    return (
      (await this.info(sdkSessionId, cwd)) ??
      (anywhere ? await this.info(sdkSessionId) : undefined)
    );
  }
}

/** The project folders of Claude Code's transcripts. */
async function projectFolders(projects: string): Promise<string[]> {
  try {
    const entries = await readdir(projects, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(projects, entry.name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}
