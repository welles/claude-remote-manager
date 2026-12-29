/** A frame of a server-sent event stream; comments have no event. */
export interface SseFrame {
  event: string | null;
  data: string | null;
}

/** Longest frame accepted, in characters (events carry whole tool results). */
const MAX_FRAME_LENGTH = 64 * 1024 * 1024;

/**
 * The frames of a server-sent event stream. Ends with the stream, and
 * throws when nothing (not even a comment) came for `idleMs`: the
 * connection was dropped on the way then.
 */
export async function* sseFrames(
  body: ReadableStream<Uint8Array>,
  idleMs: number,
): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  // Pieces of the frame not complete yet; joined only when a line ends, so
  // that large frames in many chunks stay cheap.
  let pieces: string[] = [];
  let length = 0;
  let event: string | null = null;
  let data: string[] = [];
  let seen = false;
  try {
    for (;;) {
      let timer: NodeJS.Timeout | undefined;
      const idle = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('The connection went silent')),
          idleMs,
        );
      });
      const { done, value } = await Promise.race([reader.read(), idle]).finally(
        () => clearTimeout(timer),
      );
      if (done) {
        return;
      }
      const text = decoder.decode(value, { stream: true });
      length += text.length;
      if (length > MAX_FRAME_LENGTH) {
        throw new Error('A frame of the event stream is too long');
      }
      if (!text.includes('\n')) {
        pieces.push(text);
        continue;
      }
      const lines = (pieces.join('') + text).split('\n');
      pieces = [lines.pop() ?? ''];
      for (const raw of lines) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        if (line === '') {
          if (seen) {
            yield { event, data: data.length > 0 ? data.join('\n') : null };
          }
          event = null;
          data = [];
          seen = false;
          length = pieces[0].length;
          continue;
        }
        seen = true;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const content =
          colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') {
          event = content;
        } else if (field === 'data') {
          data.push(content);
        }
      }
    }
  } finally {
    // Also ends the request when the consumer stops.
    void reader.cancel().catch(() => undefined);
  }
}
