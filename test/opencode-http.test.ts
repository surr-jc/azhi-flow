import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { opencodeFetch, turnLimit } from '../src/worker/opencode-http.js';

/**
 * The fetch the OpenCode harnesses use for their local server, and the limit on one model turn. That it outlasts the
 * 300 seconds Node's fetch waits for a response is not run here: it takes more than five minutes.
 */
describe('opencodeFetch', () => {
  let server: Server;
  let base: string;
  let handle: (q: IncomingMessage, res: ServerResponse) => void;

  beforeAll(async () => {
    server = createServer((q, res) => handle(q, res));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('sends the method, headers and body, from a URL or a Request, and returns the status, headers and body', async () => {
    handle = (q, res) => {
      let body = '';
      q.on('data', (d) => (body += d));
      q.on('end', () => {
        res.writeHead(201, { 'x-seen': `${q.method} ${q.url} ${q.headers.authorization}`, 'content-type': 'application/json' });
        res.end(JSON.stringify({ body }));
      });
    };
    for (const call of [
      () => opencodeFetch(`${base}/a?b=1`, { method: 'POST', headers: { authorization: 'Basic x' }, body: 'héllo' }),
      () => opencodeFetch(new Request(`${base}/a?b=1`, { method: 'POST', headers: { authorization: 'Basic x' }, body: 'héllo' })),
    ]) {
      const r = await call();
      expect(r.status).toBe(201);
      expect(r.headers.get('x-seen')).toBe('POST /a?b=1 Basic x');
      expect(await r.json()).toEqual({ body: 'héllo' });
    }
  });

  it('answers an empty status, and streams a response as it arrives', async () => {
    handle = (_q, res) => res.writeHead(204).end();
    const none = await opencodeFetch(base);
    expect([none.status, none.body]).toEqual([204, null]);
    let finish = () => {};
    handle = (_q, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: one\n\n');
      finish = () => res.end('data: two\n\n');
    };
    const reader = (await opencodeFetch(`${base}/events`)).body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe('data: one\n\n');
    finish();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe('data: two\n\n');
    expect((await reader.read()).done).toBe(true);
  });

  it('keeps fetch\'s error shape, so a dropped connection is still recognised, and obeys the signal', async () => {
    handle = (q) => q.socket.destroy();
    const dropped = await opencodeFetch(base).catch((e: Error & { cause?: Error }) => e);
    expect(dropped).toMatchObject({ name: 'TypeError', message: 'fetch failed' });
    // The harness retries a read when this matches.
    expect((dropped as { cause: Error }).cause.message).toMatch(/ECONNRESET|socket/i);
    handle = () => {};
    const abort = new AbortController();
    setTimeout(() => abort.abort(new Error('stop waiting')), 50);
    await expect(opencodeFetch(base, { signal: abort.signal })).rejects.toThrow('stop waiting');
    await expect(opencodeFetch(base, { signal: abort.signal })).rejects.toThrow('stop waiting');
  });

  it('interrupts a turn on cancellation, then drops the request if OpenCode does not end it', async () => {
    handle = () => {};
    const cancel = new AbortController();
    let interrupts = 0;
    const limit = turnLimit({ deadline: Date.now() + 60_000, cancel: cancel.signal, interrupt: () => interrupts++, graceMs: 50 });
    const waiting = opencodeFetch(base, { signal: limit.signal });
    setTimeout(() => cancel.abort(), 20);
    await expect(waiting).rejects.toThrow('did not end the turn');
    expect(interrupts).toBe(1);
    limit.done();
  });

  it('leaves a turn that ends in time alone, and lets an interrupted one answer within the grace', async () => {
    let interrupts = 0;
    const o = { cancel: new AbortController().signal, interrupt: () => interrupts++, graceMs: 50 };
    const quick = turnLimit({ ...o, deadline: Date.now() + 60_000 });
    quick.done();
    let answer = () => {};
    handle = (_q, res) => (answer = () => res.end('ended'));
    // Past the deadline: the interrupt is what makes OpenCode answer.
    const late = turnLimit({ ...o, deadline: Date.now() - 1, graceMs: 5000, interrupt: () => (interrupts++, answer()) });
    expect(await (await opencodeFetch(base, { signal: late.signal })).text()).toBe('ended');
    late.done();
    expect(interrupts).toBe(1);
    expect([quick.signal.aborted, late.signal.aborted]).toEqual([false, false]);
  });
});
