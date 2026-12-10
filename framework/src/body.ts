/** Enforce byte and time budgets while consuming request streams, before allocating a body. */
export class BodyLimitError extends Error {}
/** The body didn't arrive within the time budget (a BodyLimitError, so existing catches still match). */
export class BodyTimeoutError extends BodyLimitError {}
const EMPTY = new Uint8Array(0);
export async function readBody(body: ReadableStream<Uint8Array> | null, max: number, timeoutMs = 30_000): Promise<Uint8Array> {
  if (!body) return EMPTY;
  const reader = body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { reject(new BodyTimeoutError("body read timed out")); void reader.cancel().catch(() => {}); }, timeoutMs);
  });
  const chunks: Uint8Array[] = [];
  let size = 0;
  let eof = false;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) {
        eof = true;
        break;
      }
      size += value.byteLength;
      if (size > max) throw new BodyLimitError("request body too large");
      chunks.push(value);
    }
    if (chunks.length === 0) return EMPTY;
    if (chunks.length === 1) return chunks[0];
    const result = new Uint8Array(size);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  } finally {
    clearTimeout(timer);
    if (!eof) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
