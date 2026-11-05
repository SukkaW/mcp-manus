import { newQueue } from '@henrygd/queue/rl';
import type { Queue } from '@henrygd/queue/rl';
import { extractErrorMessage } from 'foxts/extract-error-message';
import ky, { isHTTPError, isNetworkError } from 'ky';
import type { KyInstance, SearchParamsOption } from 'ky';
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
  pollQueue?: PollQueue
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
  poll?: boolean,
  /** Ends the request, its retries and the waits between them. */
  signal?: AbortSignal
}

const MAX_RATE_LIMIT_RETRIES = 5;
/**
 * Network failures and 5xx are retried for GET only: a POST that failed mid-flight may already have
 * created the task or sent the message. A request timeout is not retried either: the caller has
 * already waited `timeoutMs`, and three more hangs would cost minutes.
 */
const MAX_TRANSIENT_RETRIES = 3;
const MAX_BACKOFF_MS = 60000;

type ErrorBody = Partial<ErrorResponse> & Record<string, unknown>;

function parseBody(text: string): ErrorBody | undefined {
  try {
    return text ? JSON.parse(text) as ErrorBody : undefined;
  } catch {
    return undefined;
  }
}

function apiError(method: string, endpoint: string, status: number, body: ErrorBody | undefined): ManusApiError {
  return new ManusApiError(
    body?.error?.message ?? `Manus API ${method} ${endpoint} failed with HTTP ${status}`,
    {
      status,
      code: body?.error?.code ?? (status === 429 ? 'rate_limited' : `http_${status}`),
      requestId: body?.request_id
    }
  );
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

  private readonly fetch: typeof globalThis.fetch;
  private readonly timeoutMs: number;
  private readonly transferTimeoutMs: number;
  private readonly api: KyInstance;

  constructor(private readonly options: ManusClientOptions) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 60000;
    this.transferTimeoutMs = options.transferTimeoutMs ?? 600000;
    this.api = ky.create({
      prefix: options.baseUrl ?? MANUS_API_BASE_URL,
      headers: { accept: 'application/json' },
      // `send` starts the timeout once a request leaves the poll queue; ky's would count the time spent queued.
      timeout: false,
      retry: {
        limit: MAX_RATE_LIMIT_RETRIES + MAX_TRANSIENT_RETRIES,
        methods: ['get', 'post'],
        delay: (attempt) => 1000 * (2 ** (attempt - 1)),
        jitter: (delay) => delay + (Math.random() * 1000),
        backoffLimit: MAX_BACKOFF_MS,
        maxRetryAfter: MAX_BACKOFF_MS
      },
      hooks: {
        afterResponse: [({ response }) => {
          this.lastRateLimit = {
            limit: headerNumber(response.headers, 'x-ratelimit-limit'),
            remaining: headerNumber(response.headers, 'x-ratelimit-remaining'),
            reset: headerNumber(response.headers, 'x-ratelimit-reset')
          };
        }]
      }
    });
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

  taskDetail(taskId: string, signal?: AbortSignal) {
    return this.get<TaskDetailResponse>('/v2/task.detail', { task_id: taskId }, true, signal);
  }

  taskList(params: ListTasksParams = {}) {
    return this.get<ListTasksResponse>('/v2/task.list', params);
  }

  taskListMessages(params: ListMessagesParams, signal?: AbortSignal) {
    return this.get<ListMessagesResponse>('/v2/task.listMessages', params, true, signal);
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

  artifactList(params: ListArtifactsParams = {}, signal?: AbortSignal) {
    return this.get<ListArtifactsResponse>('/v2/artifact.list', params, false, signal);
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
  async downloadFromUrl(url: string, signal?: AbortSignal): Promise<Response> {
    const res = await this.transfer(url, { method: 'GET' }, signal);
    if (!res.ok) {
      await res.body?.cancel();
      throw new ManusApiError(`Download failed with HTTP ${res.status}`, { status: res.status, code: `http_${res.status}` });
    }
    return res;
  }

  private async transfer(url: string, init: { method: 'PUT' | 'GET', body?: Blob }, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.transferTimeoutMs);
    try {
      return await this.fetch(url, { ...init, signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
    } catch (error) {
      throw new ManusApiError(extractErrorMessage(error) ?? 'transfer failed', { status: 0, code: 'network', cause: error });
    }
  }

  private get<T>(endpoint: string, query?: Query, poll = false, signal?: AbortSignal) {
    return this.request<T>('GET', endpoint, { query, poll, signal });
  }

  private post<T>(endpoint: string, body: unknown) {
    return this.request<T>('POST', endpoint, { body });
  }

  /**
   * Buffers the body inside the attempt, so a connection dropped mid-body is a network error ky can retry.
   * Reading a clone buffers the original through the tee; rebuilding a `Response` would reject statuses `fetch` accepts.
   */
  private readonly send: typeof globalThis.fetch = async (input, init) => {
    // ky carries the caller's signal on the Request; an init signal would replace it.
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const res = await this.fetch(input, { ...init, signal: input instanceof Request ? AbortSignal.any([timeout, input.signal]) : timeout });
    if (res.body) await res.clone().arrayBuffer();
    return res;
  };

  private async request<T>(method: 'GET' | 'POST', endpoint: string, init: RequestInit, retriedAuth = false): Promise<T> {
    const apiKey = await this.options.getApiKey();
    const { pollQueue } = this.options;
    let rateLimitRetries = 0;
    let transientRetries = 0;

    let res: Response;
    let text: string;
    try {
      res = await this.api(endpoint, {
        method,
        headers: { 'x-manus-api-key': apiKey },
        searchParams: init.query as SearchParamsOption,
        json: init.body,
        signal: init.signal,
        fetch: pollQueue && init.poll ? (input, options) => pollQueue.add(() => this.send(input, options)) : this.send,
        retry: {
          shouldRetry({ error }) {
            if (isHTTPError(error) && error.response.status === 429) return ++rateLimitRetries <= MAX_RATE_LIMIT_RETRIES;
            const transient = isHTTPError(error) ? error.response.status >= 500 : isNetworkError(error);
            return method === 'GET' && transient && ++transientRetries <= MAX_TRANSIENT_RETRIES;
          }
        }
      });
      text = await res.text();
    } catch (error) {
      if (!isHTTPError(error)) {
        throw new ManusApiError(extractErrorMessage(isNetworkError(error) ? error.cause : error) ?? 'request failed', { status: 0, code: 'network', cause: error });
      }
      if (!retriedAuth && error.response.status === 401 && this.options.onUnauthorized) {
        await this.options.onUnauthorized();
        return this.request<T>(method, endpoint, init, true);
      }
      // ky parses `data` only for a JSON content type and leaves any other body as text.
      throw apiError(method, endpoint, error.response.status, typeof error.data === 'string' ? parseBody(error.data) : error.data as ErrorBody | undefined);
    }

    const json = parseBody(text);
    if (json && json.ok !== false) return json as T;
    throw apiError(method, endpoint, res.status, json);
  }
}
