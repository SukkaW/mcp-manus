import { newQueue } from '@henrygd/queue/rl';
import type { Queue } from '@henrygd/queue/rl';
import { extractErrorMessage } from 'foxts/extract-error-message';
import { isNetworkError } from 'foxts/is-network-error';
import { wait } from 'foxts/wait';
import type {
  ConfirmActionRequest, ConfirmActionResponse,
  CreateProjectRequest, CreateProjectResponse,
  CreateTaskRequest, CreateTaskResponse,
  DeleteTaskResponse,
  ErrorResponse,
  FileDetailResponse,
  ListArtifactsParams, ListArtifactsResponse,
  ListConnectorsResponse,
  ListMessagesParams, ListMessagesResponse,
  ListProjectsResponse,
  ListSkillsResponse,
  ListTasksParams, ListTasksResponse,
  RateLimitInfo,
  SendMessageRequest, SendMessageResponse,
  TaskDetailResponse,
  UploadFileResponse,
  UserMeResponse
} from './types';

export const MANUS_API_BASE_URL = 'https://api.manus.ai';

export interface ManusApiErrorOptions extends ErrorOptions {
  /** HTTP status, or 0 for a network failure. */
  status: number,
  code: string,
  requestId?: string
}

/** Error codes seen so far: `unauthenticated` (401), `permission_denied` (403), `not_found` (404), `rate_limited` (429). */
export class ManusApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | undefined;

  constructor(message: string, options: ManusApiErrorOptions) {
    super(message, { cause: options.cause });
    this.name = 'ManusApiError';
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
  }
}

export type PollQueue = Pick<Queue, 'add'>;

export interface ManusClientOptions {
  /** Called on every request; cache inside the provider. Never logged. */
  getApiKey: () => string | Promise<string>,
  /** Called once after a 401 before the single retry, so a rotated key can be re-read (design D15.1). */
  onUnauthorized?: () => void | Promise<void>,
  baseUrl?: string,
  fetch?: typeof globalThis.fetch,
  /** Per API request. */
  timeoutMs?: number,
  /** Per presigned upload or download, which can carry a whole artifact. */
  transferTimeoutMs?: number,
  /** Shared budget for `task.detail` and `task.listMessages`; see `createPollQueue`. */
  pollQueue?: PollQueue,
  sleep?: (ms: number) => Promise<void>
}

/** One process keeps its polling under `ratePerMinute` requests across all tasks it tracks (design D11). */
export function createPollQueue(ratePerMinute: number, concurrency = 8): Queue {
  return newQueue(concurrency, ratePerMinute, 60000);
}

/** Query parameter objects; `undefined` values are skipped. */
type Query = object;

interface RequestInit {
  query?: Query,
  body?: unknown,
  /** Run this request through `pollQueue`. */
  poll?: boolean
}

const MAX_RATE_LIMIT_RETRIES = 5;
/** Network failures, timeouts and 5xx are retried for GET only: a POST that failed mid-flight may already have created the task or sent the message. */
const MAX_TRANSIENT_RETRIES = 3;
const MAX_BACKOFF_MS = 60000;

function isTransientFailure(error: unknown): boolean {
  return isNetworkError(error) || (error instanceof DOMException && error.name === 'TimeoutError');
}
const TRAILING_SLASHES = /\/+$/;

function backoffMs(attempt: number, retryAfterHeader: string | null): number {
  const retryAfter = retryAfterHeader == null ? Number.NaN : Number(retryAfterHeader) * 1000;
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(retryAfter, MAX_BACKOFF_MS);
  }
  return Math.min((1000 * (2 ** (attempt - 1))) + (Math.random() * 1000), MAX_BACKOFF_MS);
}

function headerNumber(headers: Headers, name: string): number | undefined {
  const value = headers.get(name);
  if (value == null) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export class ManusClient {
  /** Values of the `x-ratelimit-*` headers from the most recent response. */
  lastRateLimit: RateLimitInfo | undefined;

  private readonly baseUrl: string;
  private readonly fetch: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly transferTimeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: ManusClientOptions) {
    this.baseUrl = (options.baseUrl ?? MANUS_API_BASE_URL).replace(TRAILING_SLASHES, '');
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 60000;
    this.transferTimeoutMs = options.transferTimeoutMs ?? 600000;
    this.sleep = options.sleep ?? wait;
  }

  userMe() {
    return this.get<UserMeResponse>('/v2/user.me');
  }

  projectCreate(body: CreateProjectRequest) {
    return this.post<CreateProjectResponse>('/v2/project.create', body);
  }

  projectList() {
    return this.get<ListProjectsResponse>('/v2/project.list');
  }

  taskCreate(body: CreateTaskRequest) {
    return this.post<CreateTaskResponse>('/v2/task.create', body);
  }

  taskDetail(taskId: string) {
    return this.get<TaskDetailResponse>('/v2/task.detail', { task_id: taskId }, true);
  }

  taskList(params: ListTasksParams = {}) {
    return this.get<ListTasksResponse>('/v2/task.list', params);
  }

  taskListMessages(params: ListMessagesParams) {
    return this.get<ListMessagesResponse>('/v2/task.listMessages', params, true);
  }

  taskSendMessage(body: SendMessageRequest) {
    return this.post<SendMessageResponse>('/v2/task.sendMessage', body);
  }

  taskStop(taskId: string) {
    return this.post<Record<string, never>>('/v2/task.stop', { task_id: taskId });
  }

  taskConfirmAction(body: ConfirmActionRequest) {
    return this.post<ConfirmActionResponse>('/v2/task.confirmAction', body);
  }

  /** Repeated deletes and unknown IDs both answer 404 `not_found` (P0 section 12). */
  taskDelete(taskId: string) {
    return this.post<DeleteTaskResponse>('/v2/task.delete', { task_id: taskId });
  }

  fileUpload(filename: string) {
    return this.post<UploadFileResponse>('/v2/file.upload', { filename });
  }

  fileDetail(fileId: string) {
    return this.get<FileDetailResponse>('/v2/file.detail', { file_id: fileId });
  }

  artifactList(params: ListArtifactsParams = {}) {
    return this.get<ListArtifactsResponse>('/v2/artifact.list', params);
  }

  connectorList() {
    return this.get<ListConnectorsResponse>('/v2/connector.list');
  }

  skillList(projectId?: string) {
    return this.get<ListSkillsResponse>('/v2/skill.list', { project_id: projectId });
  }

  /**
   * PUT to the presigned `upload_url` of `file.upload`. The URL points at a storage host, so the
   * request carries no API key and no content type (P0 T10: only the host is signed). A `Blob`
   * from `fs.openAsBlob` streams from disk and sets the content length.
   */
  async uploadToUrl(uploadUrl: string, body: Blob): Promise<void> {
    const res = await this.transfer(uploadUrl, { method: 'PUT', body });
    if (!res.ok) {
      throw new ManusApiError(`Upload to the presigned URL failed with HTTP ${res.status}`, { status: res.status, code: `http_${res.status}` });
    }
  }

  /** GET a presigned artifact URL (signed for 48 hours), with no API key; the caller streams the body. */
  async downloadFromUrl(url: string): Promise<Response> {
    const res = await this.transfer(url, { method: 'GET' });
    if (!res.ok) {
      await res.body?.cancel();
      throw new ManusApiError(`Download failed with HTTP ${res.status}`, { status: res.status, code: `http_${res.status}` });
    }
    return res;
  }

  private async transfer(url: string, init: { method: 'PUT' | 'GET', body?: Blob }): Promise<Response> {
    try {
      return await this.fetch(url, { ...init, signal: AbortSignal.timeout(this.transferTimeoutMs) });
    } catch (error) {
      throw new ManusApiError(extractErrorMessage(error) ?? 'transfer failed', { status: 0, code: 'network', cause: error });
    }
  }

  private get<T>(endpoint: string, query?: Query, poll = false) {
    return this.request<T>('GET', endpoint, { query, poll });
  }

  private post<T>(endpoint: string, body: unknown) {
    return this.request<T>('POST', endpoint, { body });
  }

  private async request<T>(method: 'GET' | 'POST', endpoint: string, init: RequestInit): Promise<T> {
    const url = new URL(this.baseUrl + endpoint);
    if (init.query) {
      const entries = Object.entries(init.query as Record<string, string | number | boolean | undefined>);
      for (let i = 0, len = entries.length; i < len; i++) {
        const [key, value] = entries[i];
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
    }

    let retriedAuth = false;
    let rateLimitRetries = 0;
    let transientRetries = 0;

    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- sequential retry loop
      const apiKey = await this.options.getApiKey();
      const headers: Record<string, string> = { 'x-manus-api-key': apiKey, accept: 'application/json' };
      if (init.body !== undefined) headers['content-type'] = 'application/json';

      const send = async () => {
        const res = await this.fetch(url, {
          method,
          headers,
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
          signal: AbortSignal.timeout(this.timeoutMs)
        });
        return { res, text: await res.text() };
      };

      let res: Response;
      let text: string;
      try {
        // eslint-disable-next-line no-await-in-loop -- sequential retry loop
        ({ res, text } = await (init.poll && this.options.pollQueue ? this.options.pollQueue.add(send) : send()));
      } catch (error) {
        if (method === 'GET' && transientRetries < MAX_TRANSIENT_RETRIES && isTransientFailure(error)) {
          transientRetries++;
          // eslint-disable-next-line no-await-in-loop -- sequential retry loop
          await this.sleep(backoffMs(transientRetries, null));
          continue;
        }
        throw new ManusApiError(extractErrorMessage(error) ?? 'request failed', { status: 0, code: 'network', cause: error });
      }

      this.lastRateLimit = {
        limit: headerNumber(res.headers, 'x-ratelimit-limit'),
        remaining: headerNumber(res.headers, 'x-ratelimit-remaining'),
        reset: headerNumber(res.headers, 'x-ratelimit-reset')
      };

      let json: Partial<ErrorResponse> & Record<string, unknown> | undefined;
      try {
        json = text ? JSON.parse(text) as Partial<ErrorResponse> & Record<string, unknown> : undefined;
      } catch {
        json = undefined;
      }

      if (json && res.ok && json.ok !== false) {
        return json as T;
      }

      if (!retriedAuth && res.status === 401 && this.options.onUnauthorized) {
        retriedAuth = true;
        // eslint-disable-next-line no-await-in-loop -- sequential retry loop
        await this.options.onUnauthorized();
        continue;
      }

      if (rateLimitRetries < MAX_RATE_LIMIT_RETRIES && res.status === 429) {
        rateLimitRetries++;
        // eslint-disable-next-line no-await-in-loop -- sequential retry loop
        await this.sleep(backoffMs(rateLimitRetries, res.headers.get('retry-after')));
        continue;
      }

      if (method === 'GET' && transientRetries < MAX_TRANSIENT_RETRIES && res.status >= 500) {
        transientRetries++;
        // eslint-disable-next-line no-await-in-loop -- sequential retry loop
        await this.sleep(backoffMs(transientRetries, res.headers.get('retry-after')));
        continue;
      }

      throw new ManusApiError(
        json?.error?.message ?? `Manus API ${method} ${endpoint} failed with HTTP ${res.status}`,
        {
          status: res.status,
          code: json?.error?.code ?? (res.status === 429 ? 'rate_limited' : `http_${res.status}`),
          requestId: json?.request_id
        }
      );
    }
  }
}
