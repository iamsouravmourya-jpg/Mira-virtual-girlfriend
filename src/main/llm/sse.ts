/**
 * Robust SSE `data:` extraction:
 * - streams bytes through TextDecoder({ stream: true }) so multi-byte UTF-8 (Devanagari) never splits a character;
 * - tolerates CRLF, comment/keep-alive lines, `data:[DONE]` without a space;
 * - flushes a trailing event that arrives without a final newline.
 */
export async function* sseData(res: Response): AsyncGenerator<string> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const dec = new TextDecoder('utf-8');
  let buf = '';
  const emitLine = function* (raw: string): Generator<string> {
    const line = raw.replace(/\r$/, '');
    if (!line || line.startsWith(':')) return; // keep-alive comment
    if (line.startsWith('data:')) {
      const payload = line.slice(5).replace(/^[ \t]/, '');
      if (payload) yield payload;
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        yield* emitLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\n');
      }
      if (buf.length > 1 << 20) buf = ''; // pathological non-SSE body guard
    }
    buf += dec.decode();
    yield* emitLine(buf);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** Never let a malformed provider chunk kill the whole turn. */
export function safeJsonParse<T>(data: string): T | null {
  if (data === '[DONE]') return null;
  try {
    return JSON.parse(data) as T;
  } catch {
    return null;
  }
}
