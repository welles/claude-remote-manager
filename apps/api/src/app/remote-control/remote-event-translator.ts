import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { SessionEventInput } from '@claude-remote-manager/shared-types';
import { ClaudeEventTranslator } from '../agent/claude-events';
import { userContentEvents } from '../agent/sdk-event-mapper';
import type { AgentEvent } from '../agent/agent-events';
import { describeRequest } from '../sessions/permission-requests';
import { isRecord, type JsonObject } from './remote-control-client';

/** What the session does after an event, as `worker_status` of the API. */
export type WorkerStatus = 'idle' | 'running' | 'requires_action';

export interface TranslatedRemoteEvent {
  events: SessionEventInput[];
  /** `null`: the event says nothing about it. */
  status: WorkerStatus | null;
  /** The action it waits for, with `requires_action`. */
  action: { description: string | null; tool: string | null } | null;
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value ? value : null;

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;

/** A turn's end counts also when details of it are missing. */
function completeResult(payload: JsonObject): JsonObject {
  const { errors } = payload;
  return {
    ...payload,
    is_error: payload['is_error'] === true,
    errors: Array.isArray(errors) ? errors.map(String) : [],
    duration_ms: count(payload['duration_ms']),
    num_turns: count(payload['num_turns']),
    modelUsage: {}, // not shown
  };
}

/**
 * Turns the events of a remote session into session events: they are the
 * Agent SDK's messages (translated as for the app's own sessions), what
 * the user sent, and the control messages around approvals. One per
 * history or live connection, in the order of the events.
 */
export class RemoteEventTranslator {
  private readonly claude = new ClaudeEventTranslator();
  /** Approval requests without an answer yet, with their tool call. */
  private readonly requests = new Map<string, string>();

  /** Never throws: what the app does not understand has no events. */
  translate(payload: JsonObject): TranslatedRemoteEvent {
    try {
      return this.translateKnown(payload);
    } catch {
      return { events: [], status: null, action: null };
    }
  }

  private translateKnown(payload: JsonObject): TranslatedRemoteEvent {
    const result: TranslatedRemoteEvent = {
      events: [],
      status: null,
      action: null,
    };
    switch (payload['type']) {
      case 'control_request':
        return this.request(payload);
      case 'control_response': {
        const response = isRecord(payload['response'])
          ? payload['response']
          : {};
        const answer = isRecord(response['response'])
          ? response['response']
          : {};
        return this.resolve(
          text(response['request_id']),
          response['subtype'] === 'success' && answer['behavior'] === 'allow'
            ? 'allow'
            : 'deny',
          'user',
          answer,
        );
      }
      case 'control_cancel_request':
        return this.resolve(
          text(payload['request_id']),
          'deny',
          'interrupted',
          {},
        );
      case 'user':
        result.events.push(...this.userText(payload));
        if (result.events.length > 0) {
          // An open approval still waits.
          result.status = this.requests.size > 0 ? null : 'running';
        }
        break;
      case 'result':
        result.events.push(...this.cancelAll());
        break;
    }
    for (const event of this.claude.translate(
      (payload['type'] === 'result'
        ? completeResult(payload)
        : payload) as unknown as SDKMessage,
    )) {
      this.agentEvent(event, payload, result);
    }
    return result;
  }

  private agentEvent(
    event: AgentEvent,
    payload: JsonObject,
    result: TranslatedRemoteEvent,
  ): void {
    switch (event.type) {
      case 'activity':
        // Not while an approval is open (parallel tool calls go on).
        result.status = this.requests.size > 0 ? null : 'running';
        return;
      case 'output':
      case 'suggestion':
        result.events.push(...event.events);
        return;
      case 'result': {
        const usage = isRecord(payload['usage']) ? payload['usage'] : {};
        result.events.push({
          type: 'turn.result',
          subtype: event.subtype,
          isError: event.isError,
          interrupted: /^aborted/.test(text(payload['terminal_reason']) ?? ''),
          durationMs: event.durationMs,
          numTurns: event.numTurns,
          usage: {
            inputTokens: count(usage['input_tokens']),
            outputTokens: count(usage['output_tokens']),
            cacheCreationInputTokens: count(
              usage['cache_creation_input_tokens'],
            ),
            cacheReadInputTokens: count(usage['cache_read_input_tokens']),
            // Only the total of the session is reported.
            costUsd: 0,
          },
          errors: event.errors,
        });
        if (
          event.isError &&
          !/^aborted/.test(text(payload['terminal_reason']) ?? '')
        ) {
          result.events.push({
            type: 'error',
            message:
              event.errors.join('\n') ||
              event.text ||
              `The turn failed (${event.subtype})`,
          });
        }
        result.status = event.queuedTurns > 0 ? 'running' : 'idle';
        return;
      }
    }
  }

  /** What a person typed, here, in the Claude app or in the terminal. */
  private userText(payload: JsonObject): SessionEventInput[] {
    const origin = isRecord(payload['origin']) ? payload['origin'] : null;
    if (
      (origin && origin['kind'] !== 'human') ||
      payload['isSynthetic'] === true ||
      payload['isMeta'] === true ||
      !isRecord(payload['message'])
    ) {
      return [];
    }
    return userContentEvents(
      text(payload['uuid']) ?? '',
      payload['message']['content'],
      text(payload['parent_tool_use_id']),
      true,
    ).filter((event) => event.type === 'user.message');
  }

  private request(payload: JsonObject): TranslatedRemoteEvent {
    const request = isRecord(payload['request']) ? payload['request'] : {};
    const requestId = text(payload['request_id']);
    const toolName = text(request['tool_name']);
    if (request['subtype'] !== 'can_use_tool' || !requestId || !toolName) {
      return { events: [], status: null, action: null };
    }
    const toolUseId = text(request['tool_use_id']) ?? requestId;
    this.requests.set(requestId, toolUseId);
    const description = text(request['description']);
    const displayName = text(request['display_name']);
    return {
      events: [
        describeRequest(
          requestId,
          {
            toolName,
            input: isRecord(request['input']) ? request['input'] : {},
            toolUseId,
            title: text(request['title']),
            description,
            displayName,
            decisionReason: text(request['decision_reason']),
            blockedPath: text(request['blocked_path']),
            agentId: text(request['agent_id']),
            gitPushes: [],
            pullRequest: null,
          },
          null,
        ),
      ],
      status: 'requires_action',
      action: { description, tool: displayName ?? toolName },
    };
  }

  private resolve(
    requestId: string | null,
    decision: 'allow' | 'deny',
    cause: 'user' | 'interrupted',
    answer: JsonObject,
  ): TranslatedRemoteEvent {
    const toolUseId = requestId ? this.requests.get(requestId) : undefined;
    if (!requestId || toolUseId === undefined) {
      return { events: [], status: null, action: null };
    }
    this.requests.delete(requestId);
    const input = isRecord(answer['updatedInput'])
      ? answer['updatedInput']
      : {};
    const answers = isRecord(input['answers'])
      ? Object.fromEntries(
          Object.entries(input['answers']).map(([question, value]) => [
            question,
            String(value),
          ]),
        )
      : null;
    return {
      events: [
        {
          type: 'permission.resolved',
          requestId,
          toolUseId,
          decision,
          scope: decision === 'allow' ? 'once' : null,
          cause,
          message: decision === 'deny' ? text(answer['message']) : null,
          answers,
          mode: null,
          sessionAllow: null,
        },
      ],
      status: this.requests.size > 0 ? null : 'running',
      action: null,
    };
  }

  /** Requests nobody answered before the turn ended. */
  private cancelAll(): SessionEventInput[] {
    return [...this.requests.keys()].flatMap(
      (id) => this.resolve(id, 'deny', 'interrupted', {}).events,
    );
  }
}
