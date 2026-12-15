import type { PushPayload } from '@claude-remote-manager/shared-types';
import { PushSender, type PushOptions } from '../web-push.channel';

/** A push message as the fake push service received it. */
export interface SentPush {
  endpoint: string;
  payload: PushPayload;
  options: PushOptions;
  subject: string;
}

/** Records pushes instead of sending them; answers with `status` per endpoint. */
export class RecordingPushSender extends PushSender {
  readonly sent: SentPush[] = [];
  /** HTTP status the push service answers for an endpoint (default 201). */
  readonly status = new Map<string, number>();

  async send(
    subscription: { endpoint: string },
    payload: string,
    options: PushOptions,
    vapid: { subject: string },
  ): Promise<void> {
    const status = this.status.get(subscription.endpoint) ?? 201;
    if (status >= 300) {
      throw Object.assign(new Error(`Received unexpected response code`), {
        statusCode: status,
        endpoint: subscription.endpoint,
        body: 'gone',
      });
    }
    this.sent.push({
      endpoint: subscription.endpoint,
      payload: JSON.parse(payload) as PushPayload,
      options,
      subject: vapid.subject,
    });
  }

  /** Payloads of a type, in order. */
  payloads<T extends PushPayload['type']>(
    type: T,
  ): Extract<PushPayload, { type: T }>[] {
    return this.sent
      .map((push) => push.payload)
      .filter(
        (payload): payload is Extract<PushPayload, { type: T }> =>
          payload.type === type,
      );
  }
}
