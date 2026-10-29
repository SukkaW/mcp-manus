import { appendArrayInPlace } from 'foxts/append-array-in-place';
import type { Task, TaskEvent, TaskStatus } from 'manus-api';

export interface FakeTaskState {
  task: Task,
  events: TaskEvent[],
  /** Status returned by successive `task.detail` calls; the last one repeats. */
  statusScript: TaskStatus[],
  detailCalls: number,
  finished: boolean,
  finish: { envelope: Record<string, unknown> | null, text: string }
}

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
  nextFinish: { envelope: Record<string, unknown> | null, text: string } | undefined;
  /** HTTP status the next `task.detail` call fails with. */
  nextDetailError: number | undefined;
  private counter = 0;
  private eventCounter = 0;

  readonly fetch: typeof globalThis.fetch = (input, init) => {
    const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    this.requests.push({ method, pathname: url.pathname, query: Object.fromEntries(url.searchParams), body });
    return Promise.resolve(this.route(url.pathname, Object.fromEntries(url.searchParams), body));
  };

  event<T extends TaskEvent['type']>(type: T, payload: Omit<Extract<TaskEvent, { type: T }>, 'id' | 'type' | 'timestamp'> = {} as never): TaskEvent {
    this.eventCounter++;
    return { id: `evt${this.eventCounter}`, timestamp: String(1_793_260_000_000 + this.eventCounter * 1000), type, ...payload } as TaskEvent;
  }

  finishWith(taskId: string, envelope: Record<string, unknown> | null, text = 'Done.'): void {
    this.state(taskId).finish = { envelope, text };
  }

  script(taskId: string, statuses: TaskStatus[]): void {
    const state = this.state(taskId);
    state.statusScript = statuses;
    state.detailCalls = 0;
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
      case '/v2/task.detail':
        return this.detail(query.task_id);
      case '/v2/task.listMessages': {
        const state = this.tasks.get(query.task_id);
        if (!state) return notFound();
        return json(200, { ok: true, task_id: query.task_id, messages: state.events, has_more: false });
      }
      case '/v2/task.sendMessage': {
        const state = this.tasks.get(String(body?.task_id));
        if (!state) return notFound();
        state.events.push(this.event('user_message', { user_message: { content: (body?.message as { content?: string }).content ?? '' } }));
        // The API keeps reporting the previous `stopped` for a moment (P0 T11).
        state.statusScript = ['stopped', 'running', 'stopped'];
        state.detailCalls = 0;
        state.finished = false;
        return json(200, { ok: true, task_id: state.task.id });
      }
      case '/v2/task.stop': {
        const state = this.tasks.get(String(body?.task_id));
        if (!state) return notFound();
        state.events.push(this.event('user_stop'), this.event('status_update', { status_update: { agent_status: 'stopped', brief: 'Manus has stopped' } }));
        state.statusScript = ['stopped'];
        state.detailCalls = 0;
        state.finished = true;
        return json(200, { ok: true });
      }
      case '/v2/task.confirmAction': {
        const state = this.tasks.get(String(body?.task_id));
        if (!state) return notFound();
        state.statusScript = ['waiting', 'running', 'stopped'];
        state.detailCalls = 0;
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
      this.nextDetailError = undefined;
      return json(status, { ok: false, error: { code: 'internal', message: 'injected failure' }, request_id: 'req' });
    }
    const state = taskId ? this.tasks.get(taskId) : undefined;
    if (!state) return notFound();
    const status = state.statusScript[Math.min(state.detailCalls, state.statusScript.length - 1)];
    state.detailCalls++;
    state.task.status = status;
    if (status === 'stopped' && !state.finished) {
      state.finished = true;
      const finishEvents = [
        this.event('assistant_message', { assistant_message: { content: state.finish.text, delivery_kind: 'result' } }),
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
