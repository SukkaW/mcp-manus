import { appendArrayInPlace } from 'foxts/append-array-in-place';
import type { Artifact, FileStatus, Task, TaskAttachment, TaskEvent, TaskStatus } from 'manus-api';

export interface FakeTaskState {
  task: Task,
  events: TaskEvent[],
  /** Status returned by successive `task.detail` calls; the last one repeats. */
  statusScript: TaskStatus[],
  detailCalls: number,
  /** The first `statusScript` index whose `stopped` ends the turn; earlier stops are stale and add no events. */
  finishAt: number,
  finished: boolean,
  finish: FakeFinish
}

export interface FakeFinish {
  envelope: Record<string, unknown> | null,
  text: string,
  /** Output files of the final answer, from `artifact()`. */
  attachments?: TaskAttachment[],
  /** The final message comes without `delivery_kind: "result"`. */
  unmarked?: boolean
}

interface StoredBody {
  body: Uint8Array,
  withLength: boolean,
  refuse: boolean
}

export const FAKE_STORAGE = 'https://fake-storage.test';

export interface RecordedRequest {
  method: string,
  pathname: string,
  query: Record<string, string>,
  body: Record<string, unknown> | undefined
}

export const DEFAULT_ENVELOPE = { outcome: 'done', summary: 'Finished.', question: null, changed_files: [], open_questions: [] };

const LEGACY_PROFILE: Record<string, string> = { standard: 'manus-1.6', lite: 'manus-1.6-lite', max: 'manus-1.6-max' };

/** In-memory stand-in for api.manus.ai, driven through `fetch`. Shapes follow the P0 recordings. */
export class FakeManus {
  readonly requests: RecordedRequest[] = [];
  readonly tasks = new Map<string, FakeTaskState>();
  /** Status script applied to the next created task. */
  nextScript: TaskStatus[] = ['running', 'stopped'];
  /** Final message and envelope of the next created task. */
  nextFinish: FakeFinish | undefined;
  /** HTTP status the next `task.detail` calls fail with, for `nextDetailErrorRepeats` calls (the client retries 5xx three times; `Retry-After: 0` keeps a 503 retry from waiting). */
  nextDetailError: number | undefined;
  nextDetailErrorRepeats = 1;
  /** How many `file.detail` calls report `pending` before `uploaded`. */
  pendingDetailChecks = 0;
  /** Entries returned by `artifact.list`. */
  artifacts: Artifact[] = [];
  readonly uploads = new Map<string, { filename: string, bytes: number, status: FileStatus }>();
  private readonly storage = new Map<string, StoredBody>();
  private counter = 0;
  private eventCounter = 0;
  private artifactCounter = 0;

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const { method } = request;
    const text = url.origin === FAKE_STORAGE ? '' : await request.text();
    const body = text ? JSON.parse(text) as Record<string, unknown> : undefined;
    this.requests.push({ method, pathname: url.pathname, query: Object.fromEntries(url.searchParams), body });
    if (url.origin === FAKE_STORAGE) return this.storageRoute(method, url.pathname, init?.body);
    return this.route(url.pathname, Object.fromEntries(url.searchParams), body);
  };

  /** An output file of a final answer, served from the fake storage host. */
  artifact(filename: string, body: string | Uint8Array, options: { withLength?: boolean, url?: boolean } = {}): TaskAttachment {
    this.artifactCounter++;
    const pathname = `/artifacts/${this.artifactCounter}/${filename}`;
    this.storage.set(pathname, { body: typeof body === 'string' ? new TextEncoder().encode(body) : body, withLength: options.withLength ?? true, refuse: false });
    return {
      type: 'file',
      filename,
      content_type: 'text/plain',
      file_uid: `uid-${this.artifactCounter}`,
      path: `/home/ubuntu/${filename}`,
      ...(options.url ?? true) && { url: `${FAKE_STORAGE}${pathname}` }
    };
  }

  /** Makes the storage host answer 403 for this URL, like an expired signed link. */
  refuse(url: string): void {
    const entry = this.storage.get(new URL(url).pathname);
    if (!entry) throw new Error(`fake storage has no ${url}`);
    entry.refuse = true;
  }

  private async storageRoute(method: string, pathname: string, body: unknown): Promise<Response> {
    if (method === 'PUT' && pathname.startsWith('/upload/')) {
      const fileId = pathname.slice('/upload/'.length);
      const upload = this.uploads.get(fileId);
      if (!upload) return new Response('no such upload', { status: 404 });
      if (!(body instanceof Blob)) return new Response('expected a Blob body', { status: 400 });
      upload.bytes = (await body.arrayBuffer()).byteLength;
      upload.status = 'uploaded';
      return new Response(null, { status: 200 });
    }
    const entry = this.storage.get(pathname);
    if (!entry) return new Response('not found', { status: 404 });
    if (entry.refuse) return new Response('expired', { status: 403 });
    return new Response(entry.body, { status: 200, headers: entry.withLength ? { 'content-length': String(entry.body.byteLength) } : {} });
  }

  event<T extends TaskEvent['type']>(type: T, payload: Omit<Extract<TaskEvent, { type: T }>, 'id' | 'type' | 'timestamp'> = {} as never): TaskEvent {
    this.eventCounter++;
    return { id: `evt${this.eventCounter}`, timestamp: String(1_793_260_000_000 + this.eventCounter * 1000), type, ...payload } as TaskEvent;
  }

  finishWith(taskId: string, envelope: Record<string, unknown> | null, text = 'Done.', attachments?: TaskAttachment[]): void {
    this.state(taskId).finish = { envelope, text, attachments };
  }

  script(taskId: string, statuses: TaskStatus[], finishAt = 0): void {
    const state = this.state(taskId);
    state.statusScript = statuses;
    state.detailCalls = 0;
    state.finishAt = finishAt;
    state.finished = false;
  }

  pushEvents(taskId: string, ...events: TaskEvent[]): void {
    appendArrayInPlace(this.state(taskId).events, events);
  }

  state(taskId: string): FakeTaskState {
    const state = this.tasks.get(taskId);
    if (state) return state;
    throw new Error(`fake task ${taskId} does not exist`);
  }

  private route(pathname: string, query: Record<string, string>, body: Record<string, unknown> | undefined): Response {
    switch (pathname) {
      case '/v2/user.me':
        return json(200, { ok: true, user_id: 'u1', name: 'Test User' });
      case '/v2/connector.list':
        return json(200, { ok: true, data: [{ id: 'gmail', name: 'Gmail', type: 'builtin', category: 'communication' }] });
      case '/v2/skill.list':
        return json(200, { ok: true, data: [{ id: 'skill-1', name: 'Research', owner_type: 'official' }] });
      case '/v2/task.create':
        return this.createTask(body ?? {});
      case '/v2/file.upload': {
        const id = `file-${this.uploads.size + 1}`;
        const filename = typeof body?.filename === 'string' ? body.filename : 'upload';
        this.uploads.set(id, { filename, bytes: 0, status: 'pending' });
        return json(200, { ok: true, file: { id, status: 'pending', filename }, upload_url: `${FAKE_STORAGE}/upload/${id}`, upload_expires_at: '1793260180' });
      }
      case '/v2/file.detail': {
        const upload = this.uploads.get(query.file_id);
        if (!upload) return notFound();
        let status: FileStatus = upload.status;
        if (status === 'uploaded' && this.pendingDetailChecks > 0) {
          this.pendingDetailChecks--;
          status = 'pending';
        }
        return json(200, { ok: true, file: { id: query.file_id, filename: upload.filename, status, bytes: String(upload.bytes) } });
      }
      case '/v2/artifact.list':
        return json(200, { ok: true, data: this.artifacts, has_more: false });
      case '/v2/task.detail':
        return this.detail(query.task_id);
      case '/v2/task.listMessages': {
        const state = this.tasks.get(query.task_id);
        if (!state) return notFound();
        let messages = state.events;
        if (query.start_event_id) {
          const start = messages.findIndex((event) => event.id === query.start_event_id);
          if (start === -1) return json(404, { ok: false, error: { code: 'not_found', message: 'event not found' }, request_id: 'req' });
          messages = messages.slice(start);
        }
        if (query.order === 'desc') messages = messages.toReversed();
        return json(200, { ok: true, task_id: query.task_id, messages, has_more: false });
      }
      case '/v2/task.sendMessage': {
        const state = this.tasks.get(String(body?.task_id));
        if (!state) return notFound();
        state.events.push(this.event('user_message', { user_message: { content: (body?.message as { content?: string }).content ?? '' } }));
        // The API keeps reporting the previous `stopped` for a moment (P0 T11).
        state.statusScript = ['stopped', 'running', 'stopped'];
        state.detailCalls = 0;
        state.finishAt = 0;
        state.finished = false;
        return json(200, { ok: true, task_id: state.task.id });
      }
      case '/v2/task.stop': {
        const state = this.tasks.get(String(body?.task_id));
        if (!state) return notFound();
        state.events.push(this.event('user_stop'), this.event('status_update', { status_update: { agent_status: 'stopped', brief: 'Manus has stopped' } }));
        state.statusScript = ['stopped'];
        state.detailCalls = 0;
        state.finishAt = 0;
        state.finished = true;
        return json(200, { ok: true });
      }
      case '/v2/task.delete': {
        const id = String(body?.task_id);
        if (!this.tasks.delete(id)) return notFound();
        return json(200, { ok: true, id, deleted: true });
      }
      case '/v2/task.confirmAction': {
        const state = this.tasks.get(String(body?.task_id));
        if (!state) return notFound();
        state.statusScript = ['waiting', 'running', 'stopped'];
        state.detailCalls = 0;
        state.finishAt = 0;
        state.finished = false;
        return json(200, { ok: true, task_id: state.task.id, confirmed: true });
      }
      default:
        return json(404, { ok: false, error: { code: 'not_found', message: `no route ${pathname}` } });
    }
  }

  private createTask(body: Record<string, unknown>): Response {
    this.counter++;
    const id = `task${String(this.counter).padStart(18, '0')}`;
    const profile = typeof body.agent_profile === 'string' && body.agent_profile ? body.agent_profile : 'standard';
    const task: Task = {
      id,
      status: 'running',
      title: typeof body.title === 'string' ? body.title : 'New task',
      task_url: `https://manus.im/app/${id}`,
      agent_profile: LEGACY_PROFILE[profile] ?? `manus-1.6-${profile}`,
      has_running_background_jobs: false,
      created_at: '1793260000'
    };
    const message = body.message as { content?: string } | undefined;
    this.tasks.set(id, {
      task,
      events: [this.event('user_message', { user_message: { content: message?.content ?? '' } }), this.event('status_update', { status_update: { agent_status: 'running' } })],
      statusScript: this.nextScript,
      detailCalls: 0,
      finishAt: 0,
      finished: false,
      finish: this.nextFinish ?? { envelope: DEFAULT_ENVELOPE, text: 'Done.' }
    });
    this.nextScript = ['running', 'stopped'];
    this.nextFinish = undefined;
    return json(200, { ok: true, task_id: id, task_title: task.title, task_url: task.task_url, share_visibility: 'private' });
  }

  private detail(taskId: string | undefined): Response {
    if (this.nextDetailError !== undefined) {
      const status = this.nextDetailError;
      if (--this.nextDetailErrorRepeats <= 0) {
        this.nextDetailError = undefined;
        this.nextDetailErrorRepeats = 1;
      }
      const failure = json(status, { ok: false, error: { code: 'internal', message: 'injected failure' }, request_id: 'req' });
      failure.headers.set('retry-after', '0');
      return failure;
    }
    const state = taskId ? this.tasks.get(taskId) : undefined;
    if (!state) return notFound();
    const status = state.statusScript[Math.min(state.detailCalls, state.statusScript.length - 1)];
    state.detailCalls++;
    state.task.status = status;
    state.task.credit_usage = state.detailCalls;
    if (status === 'stopped' && !state.finished && state.detailCalls > state.finishAt) {
      state.finished = true;
      const finishEvents = [
        this.event('assistant_message', { assistant_message: { content: state.finish.text, delivery_kind: state.finish.unmarked ? undefined : 'result', attachments: state.finish.attachments } }),
        this.event('status_update', { status_update: { agent_status: 'stopped', brief: 'Manus finished working' } })
      ];
      if (state.finish.envelope) {
        finishEvents.push(this.event('structured_output_result', { structured_output_result: { success: true, value: state.finish.envelope } }));
      }
      appendArrayInPlace(state.events, finishEvents);
    }
    return json(200, { ok: true, task: { ...state.task } });
  }
}

function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { 'x-ratelimit-limit': '1000', 'x-ratelimit-remaining': '999', 'x-ratelimit-reset': '60' } });
}

function notFound(): Response {
  return json(404, { ok: false, error: { code: 'not_found', message: 'task not found' }, request_id: 'req' });
}

/** A clock whose `sleep` advances time instantly, for the wait loop. */
export function fakeTimers(start = 1_793_260_000_000) {
  let current = start;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
    sleep(ms: number, signal: AbortSignal | undefined) {
      if (signal?.aborted) return Promise.reject(new Error('aborted'));
      sleeps.push(ms);
      current += ms;
      return Promise.resolve();
    }
  };
}
