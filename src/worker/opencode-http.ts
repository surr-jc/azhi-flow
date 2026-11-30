import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';

/** How long OpenCode gets to end a turn it was told to stop, before the request waiting for it is dropped. */
export const INTERRUPT_GRACE_MS = 60_000;

/**
 * fetch for the step's own OpenCode server (plain http on loopback; redirects are not followed). A turn is one request
 * that is answered only when the model has finished (`session.wait`, or `session.prompt` in OpenCode 1), and Node's
 * fetch gives up on a response that has not started after 300 seconds, failing a step whose turn is merely long. This
 * has no time limit of its own: the step's deadline and cancellation bound a turn (`turnLimit`). Failures keep
 * fetch's shape, a TypeError 'fetch failed' with the network error as its cause.
 */
export const opencodeFetch: typeof fetch = async (input, init) => {
  const req = new Request(input, init);
  const body = req.body ? Buffer.from(await req.arrayBuffer()) : undefined;
  req.signal.throwIfAborted();
  return new Promise<Response>((resolve, reject) => {
    const fail = (cause: unknown) => reject(req.signal.aborted ? req.signal.reason : new TypeError('fetch failed', { cause }));
    const out = httpRequest(
      req.url,
      // No connection reuse: every step's OpenCode may listen on the same port as the one before it.
      { method: req.method, headers: { ...Object.fromEntries(req.headers), ...(body ? { 'content-length': String(body.length) } : {}) }, signal: req.signal, agent: false },
      (res) => {
        try {
          const headers = new Headers();
          for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
          const status = res.statusCode ?? 0;
          const empty = req.method === 'HEAD' || status === 204 || status === 205 || status === 304;
          if (empty) res.resume();
          resolve(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), { status, statusText: res.statusMessage, headers }));
        } catch (e) {
          res.destroy();
          fail(e);
        }
      },
    );
    out.on('error', fail);
    out.end(body);
  });
};

/**
 * Bounds one model turn. At the step's deadline, or when the step is cancelled, `interrupt` asks OpenCode to end the
 * turn, which answers the waiting request. If it has not answered `graceMs` later, `signal` aborts that request, so a
 * hung server cannot hold the step. Call `done` when the turn is over.
 */
export function turnLimit(o: { deadline: number; cancel: AbortSignal; interrupt: () => void; graceMs?: number }): { signal: AbortSignal; done: () => void } {
  const abort = new AbortController();
  let grace: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (grace) return;
    o.interrupt();
    grace = setTimeout(() => abort.abort(new Error('opencode did not end the turn after it was interrupted')), o.graceMs ?? INTERRUPT_GRACE_MS);
  };
  const timer = setTimeout(stop, Math.max(1000, o.deadline - Date.now()));
  if (o.cancel.aborted) stop();
  else o.cancel.addEventListener('abort', stop, { once: true });
  return {
    signal: abort.signal,
    done: () => {
      clearTimeout(timer);
      clearTimeout(grace);
      o.cancel.removeEventListener('abort', stop);
    },
  };
}
