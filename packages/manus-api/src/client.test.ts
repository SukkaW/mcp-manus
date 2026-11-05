import { mock } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { describe, it } from 'mocha';
import { expect } from 'earl';
import { nullthrow } from 'foxts/guard';
import { noop } from 'foxts/noop';
import { wait } from 'foxts/wait';
import { ManusApiError, ManusClient } from './client';
import type { PollQueue } from './client';

interface Recorded {
  url: URL,
  method: string,
  headers: Record<string, string>,
  body: string | undefined
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return Response.json(body, { status, headers });
}

function createFetch(responses: Array<Response | Error>) {
  const calls: Recorded[] = [];
  let next = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    calls.push({
      url: new URL(request.url),
      method: request.method,
      headers: Object.fromEntries(request.headers),
      body: request.body ? await request.text() : undefined
    });
    const response = nullthrow(responses.at(next++), 'unexpected request');
    if (Error.isError(response)) throw response;
    return response;
  };
  return { fetch, calls };
}

const rateLimited = () => jsonResponse(429, { ok: false, error: { code: 'rate_limited', message: 'slow down' } }, { 'retry-after': '1' });

function createClient(responses: Array<Response | Error>, overrides: Partial<ConstructorParameters<typeof ManusClient>[0]> = {}) {
  const { fetch, calls } = createFetch(responses);
  const client = new ManusClient({ getApiKey: () => 'secret-key', fetch, ...overrides });
  return { client, calls };
}

const MAX_TIMER_ROUNDS = 100;

/** Runs `request` under mocked timers, firing each retry delay at once, and returns the delays ky waited in order. */
async function withRetryDelays<T>(request: () => Promise<T>) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const delays: number[] = [];
  try {
    let settled = false;
    const promise = request().finally(() => {
      settled = true;
    });
    promise.catch(noop);
    for (let rounds = 0; !settled; rounds++) {
      // A request that never settles would otherwise leave the timers mocked for every later test.
      if (rounds === MAX_TIMER_ROUNDS) throw new Error('The request did not settle under mocked timers');
      // eslint-disable-next-line no-await-in-loop -- let the request reach its next timer before firing it
      await setImmediate();
      const before = Date.now();
      mock.timers.runAll();
      if (Date.now() > before) delays.push(Date.now() - before);
    }
    return { promise, delays };
  } finally {
    mock.timers.reset();
  }
}

describe('ManusClient', () => {
  it('sends the key header and query parameters, skipping undefined values', async () => {
    const { client, calls } = createClient([jsonResponse(200, { ok: true, task_id: 't', messages: [], has_more: false })]);
    const result = await client.taskListMessages({ task_id: 't', verbose: true, limit: undefined, order: 'asc' });

    expect(result.messages).toEqual([]);
    expect(calls[0].method).toEqual('GET');
    expect(calls[0].url.pathname).toEqual('/v2/task.listMessages');
    expect(calls[0].url.searchParams.get('task_id')).toEqual('t');
    expect(calls[0].url.searchParams.get('verbose')).toEqual('true');
    expect(calls[0].url.searchParams.get('order')).toEqual('asc');
    expect(calls[0].url.searchParams.has('limit')).toEqual(false);
    expect(calls[0].headers['x-manus-api-key']).toEqual('secret-key');
    expect(calls[0].body).toEqual(undefined);
  });

  it('posts JSON bodies', async () => {
    const { client, calls } = createClient([jsonResponse(200, { ok: true, task_id: 'abc', task_url: 'https://manus.im/app/abc' })]);
    const result = await client.taskCreate({ message: { content: 'hi' }, execution_environment: { kind: 'sandbox' } });

    expect(result.task_id).toEqual('abc');
    expect(calls[0].method).toEqual('POST');
    expect(calls[0].headers['content-type']).toEqual('application/json');
    expect(JSON.parse(calls[0].body!)).toEqual({ message: { content: 'hi' }, execution_environment: { kind: 'sandbox' } });
  });

  it('turns the error envelope into ManusApiError', async () => {
    const { client } = createClient([
      jsonResponse(403, { ok: false, request_id: 'req-1', error: { code: 'permission_denied', message: 'Not authorized to create a task on this device' } })
    ]);

    try {
      await client.taskCreate({ message: { content: 'x' } });
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeA(ManusApiError);
      expect((error as ManusApiError).message).toEqual('Not authorized to create a task on this device');
      expect((error as ManusApiError).status).toEqual(403);
      expect((error as ManusApiError).code).toEqual('permission_denied');
      expect((error as ManusApiError).requestId).toEqual('req-1');
    }
  });

  it('reads the error envelope whatever the content type', async () => {
    const { client } = createClient([
      jsonResponse(400, { ok: false, request_id: 'req-2', error: { code: 'invalid_argument', message: 'bad limit' } }, { 'content-type': 'text/plain' })
    ]);
    await expect(client.userMe()).toBeRejectedWith(ManusApiError, 'bad limit');
  });

  it('rejects a 2xx response whose body says ok=false', async () => {
    const { client } = createClient([jsonResponse(200, { ok: false, error: { code: 'weird', message: 'nope' } })]);
    await expect(client.userMe()).toBeRejectedWith(ManusApiError, 'nope');
  });

  it('re-reads the key once after a 401', async () => {
    let unauthorizedCalls = 0;
    const keys = ['stale-key', 'fresh-key'];
    const { client, calls } = createClient([
      jsonResponse(401, { ok: false, error: { code: 'unauthenticated', message: 'missing authentication' } }),
      jsonResponse(200, { ok: true, user_id: 'u1' })
    ], {
      getApiKey: () => keys[Math.min(unauthorizedCalls, 1)],
      onUnauthorized() {
        unauthorizedCalls++;
      }
    });

    const result = await client.userMe();
    expect(result.user_id).toEqual('u1');
    expect(unauthorizedCalls).toEqual(1);
    expect(calls.map((c) => c.headers['x-manus-api-key'])).toEqual(['stale-key', 'fresh-key']);
  });

  it('gives up after the second 401', async () => {
    const { client } = createClient([
      jsonResponse(401, { ok: false, error: { code: 'unauthenticated', message: 'nope' } }),
      jsonResponse(401, { ok: false, error: { code: 'unauthenticated', message: 'still nope' } })
    ], { onUnauthorized: noop });

    await expect(client.userMe()).toBeRejectedWith(ManusApiError, 'still nope');
  });

  it('backs off on 429 and honors Retry-After', async () => {
    const { client } = createClient([
      jsonResponse(429, { ok: false, error: { code: 'rate_limited', message: 'slow down' } }, { 'retry-after': '2' }),
      jsonResponse(429, { ok: false, error: { code: 'rate_limited', message: 'slow down' } }),
      jsonResponse(200, { ok: true, user_id: 'u1' })
    ]);

    const { promise, delays } = await withRetryDelays(() => client.userMe());
    expect((await promise).user_id).toEqual('u1');
    expect(delays.length).toEqual(2);
    expect(delays[0]).toEqual(2000);
    expect(delays[1]).toBeGreaterThanOrEqual(2000);
    expect(delays[1]).toBeLessThanOrEqual(3000);
  });

  it('stops retrying 429 after the retry budget', async () => {
    const { client } = createClient([rateLimited(), rateLimited(), rateLimited(), rateLimited(), rateLimited(), rateLimited()]);

    const { promise, delays } = await withRetryDelays(() => client.userMe());
    await expect(promise).toBeRejectedWith(ManusApiError, 'slow down');
    expect(delays.length).toEqual(5);
  });

  it('wraps network failures', async () => {
    const { client } = createClient([new TypeError('fetch failed')]);
    try {
      await client.taskCreate({ message: { content: 'x' } });
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeA(ManusApiError);
      expect((error as ManusApiError).status).toEqual(0);
      expect((error as ManusApiError).code).toEqual('network');
      expect((error as ManusApiError).message).toInclude('fetch failed');
    }
  });

  it('lets the caller\'s signal end a download whose response never starts', async () => {
    const client = new ManusClient({
      getApiKey: () => 'k',
      fetch: (_input, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })
    });
    const stop = new AbortController();
    const download = client.downloadFromUrl('https://storage.example/a.bin', stop.signal);
    stop.abort();
    await expect(download).toBeRejectedWith(ManusApiError);
  });

  it('lets the caller\'s signal end a hanging API request and the retries of a failing one', async () => {
    const hanging = new ManusClient({
      getApiKey: () => 'k',
      fetch: (_input, init) => new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) reject(new Error('aborted'));
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      })
    });
    const stop = new AbortController();
    const detail = hanging.taskDetail('t1', stop.signal);
    stop.abort();
    await expect(detail).toBeRejectedWith(ManusApiError);

    let calls = 0;
    const failing = new ManusClient({
      getApiKey: () => 'k',
      fetch() {
        calls++;
        return Promise.resolve(jsonResponse(503, { ok: false }));
      }
    });
    const stopRetries = new AbortController();
    const listed = failing.taskListMessages({ task_id: 't1' }, stopRetries.signal);
    listed.catch(noop);
    await wait(50);
    stopRetries.abort();
    await expect(listed).toBeRejectedWith(ManusApiError);
    expect(calls).toEqual(1);
  });

  it('retries a GET after network failures and 5xx, but never a POST or a timeout', async () => {
    const { client, calls } = createClient([
      new TypeError('fetch failed'),
      jsonResponse(503, { ok: false, error: { code: 'unavailable', message: 'later' } }),
      jsonResponse(200, { ok: true, user_id: 'u1' })
    ]);
    const { promise, delays } = await withRetryDelays(() => client.userMe());
    expect((await promise).user_id).toEqual('u1');
    expect(calls.length).toEqual(3);
    expect(delays.length).toEqual(2);

    const timedOut = createClient([new DOMException('The operation was aborted due to timeout', 'TimeoutError'), jsonResponse(200, { ok: true, user_id: 'u1' })]);
    await expect(timedOut.client.userMe()).toBeRejectedWith(ManusApiError, 'timeout');
    expect(timedOut.calls.length).toEqual(1);

    const post = createClient([new TypeError('fetch failed'), jsonResponse(200, { ok: true, task_id: 'abc', task_url: 'u' })]);
    await expect(post.client.taskCreate({ message: { content: 'x' } })).toBeRejectedWith(ManusApiError, 'fetch failed');
    expect(post.calls.length).toEqual(1);
  });

  it('retries a GET whose response body drops mid-read', async () => {
    const dropped = new Response(new ReadableStream({
      pull(controller) {
        controller.error(new TypeError('terminated'));
      }
    }), { status: 200 });
    const { client, calls } = createClient([dropped, jsonResponse(200, { ok: true, user_id: 'u1' })]);
    const { promise } = await withRetryDelays(() => client.userMe());
    expect((await promise).user_id).toEqual('u1');
    expect(calls.length).toEqual(2);
  });

  it('stops retrying transient failures after the budget', async () => {
    const { client, calls } = createClient([new TypeError('fetch failed'), new TypeError('fetch failed'), new TypeError('fetch failed'), new TypeError('fetch failed')]);
    const { promise } = await withRetryDelays(() => client.userMe());
    await expect(promise).toBeRejectedWith(ManusApiError, 'fetch failed');
    expect(calls.length).toEqual(4);
  });

  it('records the rate-limit headers of the last response', async () => {
    const { client } = createClient([
      jsonResponse(200, { ok: true, user_id: 'u1' }, { 'x-ratelimit-limit': '1000', 'x-ratelimit-remaining': '998', 'x-ratelimit-reset': '59' })
    ]);
    await client.userMe();
    expect(client.lastRateLimit).toEqual({ limit: 1000, remaining: 998, reset: 59 });
  });

  it('runs only the polling endpoints through the poll queue', async () => {
    let queued = 0;
    const pollQueue: PollQueue = {
      add<T>(fn: () => PromiseLike<T>) {
        queued++;
        return Promise.resolve(fn());
      }
    };
    const { client } = createClient([
      jsonResponse(200, { ok: true, user_id: 'u1' }),
      jsonResponse(200, { ok: true, task: { id: 't', status: 'running' } }),
      jsonResponse(200, { ok: true, task_id: 't', messages: [] })
    ], { pollQueue });

    await client.userMe();
    expect(queued).toEqual(0);
    await client.taskDetail('t');
    await client.taskListMessages({ task_id: 't' });
    expect(queued).toEqual(2);
  });
});
