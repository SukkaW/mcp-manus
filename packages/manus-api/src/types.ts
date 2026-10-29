/**
 * Manus API v2 request and response shapes.
 *
 * Sources: `openapi_v2.json` from the official `manus-api` skill, and the P0 smoke test. Where the
 * two disagree (int64 fields are serialized as decimal strings on the wire), the observed shape wins.
 */

/** int64 serialized by protobuf JSON as a decimal string; older docs say integer. */
export type Int64String = string | number;

export interface ApiError {
  code?: string,
  message?: string
}

export interface ErrorResponse {
  ok: false,
  request_id?: string,
  error?: ApiError
}

export type TaskStatus = 'running' | 'stopped' | 'waiting' | 'error';
export type ShareVisibility = 'private' | 'team' | 'public';
export type TaskType = 'standard' | 'project' | 'agent_subtask';

export interface Task {
  id: string,
  status: TaskStatus,
  /** Unix seconds */
  created_at?: Int64String,
  /** Unix seconds */
  updated_at?: Int64String,
  task_type?: TaskType,
  share_visibility?: ShareVisibility,
  title?: string,
  credit_usage?: number,
  task_url?: string,
  created_by_api_key?: { id?: string, name?: string } | null,
  /** Legacy form, e.g. `manus-1.6-max-high`. Normalize with `parseAgentProfile`. */
  agent_profile?: string,
  /** Optional and independent of `status`. Absent means unknown, not `false`. */
  has_running_background_jobs?: boolean,
  is_archived?: boolean
}

export type ContentPart =
  | { type: 'text', text: string, visibility?: 'visible' | 'hidden' }
  | { type: 'file', file_id?: string, file_url?: string, file_data?: string, filename?: string, mime_type?: string, visibility?: 'visible' }
  | { type: 'voice', file_id?: string, file_url?: string, file_data?: string, filename?: string, mime_type?: string, visibility?: 'visible' };

export interface Message {
  content: string | ContentPart[],
  connectors?: string[],
  enable_skills?: string[],
  force_skills?: string[],
  /** Bare 22-character task IDs, at most 20. */
  task_references?: string[]
}

/** Not in the public docs (biz proto `CreateTaskRequest` field 11); verified in P0 T2 and T4. */
export type ExecutionEnvironment =
  | { kind: 'sandbox' }
  | { kind: 'device', device_id: string, working_directory: string };

export interface CreateTaskRequest {
  message: Message,
  project_id?: string,
  locale?: string,
  interactive_mode?: boolean,
  hide_in_task_list?: boolean,
  share_visibility?: ShareVisibility,
  agent_profile?: string,
  title?: string,
  structured_output_schema?: Record<string, unknown>,
  execution_environment?: ExecutionEnvironment
}

export interface CreateTaskResponse {
  task_id: string,
  task_title?: string,
  task_url?: string,
  share_url?: string,
  share_visibility?: ShareVisibility
}

export interface TaskDetailResponse {
  task: Task
}

export interface ListTasksParams {
  limit?: number,
  cursor?: string,
  order?: 'asc' | 'desc',
  scope?: 'all' | 'agent_subtask' | 'project' | 'standard',
  agent_id?: string,
  project_id?: string,
  oauth_client_id?: string,
  api_key_id?: string
}

export interface ListTasksResponse {
  data: Task[],
  has_more?: boolean,
  next_cursor?: string
}

export interface TaskAttachment {
  type?: 'image' | 'file' | 'voice' | 'slides',
  filename?: string,
  url?: string,
  /** Path inside the execution environment, e.g. `/home/ubuntu/report.md`. */
  path?: string,
  content_type?: string,
  file_uid?: string,
  version_uid?: string
}

export interface QuestionExpectation {
  options?: string[],
  selection_mode?: 'single' | 'multiple',
  response_method?: 'send_message'
}

export interface StatusDetail {
  waiting_for_event_id?: string,
  waiting_for_event_type?: string,
  waiting_description?: string,
  confirm_input_schema?: Record<string, unknown>
}

export interface PlanStep {
  status?: 'todo' | 'doing' | 'done' | 'failed',
  title?: string,
  /** Unix milliseconds */
  started_at?: Int64String | null,
  /** Unix milliseconds */
  end_at?: Int64String | null
}

interface TaskEventBase {
  id: string,
  /** Unix milliseconds */
  timestamp?: Int64String
}

export type TaskEvent =
  | (TaskEventBase & {
    type: 'user_message',
    user_message: { content?: string, message_type?: 'text' | 'voice', attachments?: TaskAttachment[], hidden_content?: string[] }
  })
  | (TaskEventBase & {
    type: 'assistant_message',
    assistant_message: {
      content?: string,
      attachments?: TaskAttachment[],
      question_expectation?: QuestionExpectation,
      /** `opening`, `progress` or `result` (P0). */
      delivery_kind?: string
    }
  })
  | (TaskEventBase & { type: 'error_message', error_message: { error_type?: string, content?: string } })
  | (TaskEventBase & {
    type: 'status_update',
    status_update: { agent_status?: TaskStatus, status_detail?: StatusDetail, brief?: string, description?: string }
  })
  | (TaskEventBase & {
    type: 'tool_used',
    tool_used: {
      tool?: string,
      action_id?: string,
      status?: 'success' | 'error' | 'rollback' | 'pending_confirmation',
      brief?: string,
      description?: string,
      message?: { action?: string, param?: string },
      params?: Record<string, unknown>,
      result?: Record<string, unknown>
    }
  })
  | (TaskEventBase & { type: 'plan_update', plan_update: { steps?: PlanStep[] } })
  | (TaskEventBase & { type: 'new_plan_step', new_plan_step: { step_id?: string, title?: string } })
  | (TaskEventBase & { type: 'explanation', explanation: { content?: string } })
  | (TaskEventBase & { type: 'user_stop' })
  | (TaskEventBase & {
    type: 'structured_output_result',
    structured_output_result: { success?: boolean, value?: Record<string, unknown>, error?: string | null }
  });

export type TaskEventType = TaskEvent['type'];

export interface ListMessagesParams {
  task_id: string,
  limit?: number,
  cursor?: string,
  start_event_id?: string,
  order?: 'asc' | 'desc',
  /** `tool_used`, `plan_update`, `new_plan_step` and `explanation` are only returned when true. */
  verbose?: boolean,
  slides_format?: 'html' | 'pptx'
}

export interface ListMessagesResponse {
  task_id: string,
  messages: TaskEvent[],
  has_more?: boolean,
  next_cursor?: string
}

export interface SendMessageRequest {
  task_id: string,
  message: Message,
  /** Applies to this and later turns. Omit to keep the current profile. */
  agent_profile?: string,
  /** Armed for the next finish only; a new schema replaces the previous one. */
  structured_output_schema?: Record<string, unknown>,
  clear_connectors?: boolean
}

export interface SendMessageResponse {
  task_id: string
}

export interface ConfirmActionRequest {
  task_id: string,
  /** `status_update.status_detail.waiting_for_event_id` */
  event_id: string,
  input?: Record<string, unknown>
}

export interface ConfirmActionResponse {
  task_id: string,
  /** `false` when the input was valid but the pending action did not consume it. */
  confirmed?: boolean
}

export interface DeleteTaskResponse {
  id: string,
  deleted: boolean
}

export interface Project {
  id: string,
  name?: string,
  /** Unix seconds. `project.create` returns the Go zero time `-62135596800` (server bug). */
  created_at?: Int64String,
  instruction?: string
}

export interface CreateProjectRequest {
  name: string,
  instruction?: string
}

export interface CreateProjectResponse {
  project: Project
}

export interface ListProjectsResponse {
  data: Project[]
}

export interface UserMeResponse {
  user_id: string,
  message?: string,
  /** Not documented, returned in P0 T1. */
  name?: string,
  email?: string,
  avatar_url?: string
}

export type FileStatus = 'pending' | 'uploaded' | 'deleted' | 'error';

export interface FileRecord {
  id: string,
  filename?: string,
  status?: FileStatus,
  /** Unix seconds */
  created_at?: Int64String
}

export interface FileDetail extends FileRecord {
  bytes?: Int64String,
  content_type?: string,
  /** Unix seconds; files live 48 hours. */
  expires_at?: Int64String,
  error_message?: string | null
}

export interface UploadFileResponse {
  file: FileRecord,
  /** Presigned PUT URL, valid for 3 minutes. */
  upload_url: string,
  /** Unix seconds */
  upload_expires_at?: Int64String
}

export interface FileDetailResponse {
  file: FileDetail,
  /** Presigned GET URL, valid for at most 3 minutes. Only while `file.status` is `uploaded`. */
  download_url?: string,
  download_expires_at?: Int64String
}

export type ArtifactType = 'website' | 'mobile_app' | 'game' | 'documents' | 'slides' | 'spreadsheets' | 'images' | 'videos' | 'audio' | 'others';

export interface ArtifactSource {
  kind?: 'oauth_client' | 'api_key',
  oauth_client_id?: string,
  api_key_id?: string,
  name?: string
}

export interface Artifact {
  id: string,
  task_id?: string,
  task_title?: string,
  filename?: string,
  display_name?: string,
  type?: ArtifactType,
  file_type?: 'file' | 'image' | 'slide' | 'website' | 'webdev',
  content_type?: string,
  url?: string,
  cover_image?: string,
  favorite?: boolean,
  /** Unix seconds */
  updated_at?: Int64String,
  platform_type?: number,
  logo?: string,
  resource_uri?: string,
  source?: ArtifactSource
}

export interface ListArtifactsParams {
  limit?: number,
  cursor?: string,
  name?: string,
  type?: 'all' | ArtifactType,
  favorite?: boolean,
  oauth_client_id?: string,
  api_key_id?: string
}

export interface ListArtifactsResponse {
  data: Artifact[],
  has_more?: boolean,
  next_cursor?: string
}

export interface ConnectorInfo {
  id: string,
  name?: string,
  type?: 'builtin' | 'byok' | 'mcp',
  description?: string,
  category?: string
}

export interface ListConnectorsResponse {
  data: ConnectorInfo[]
}

export interface Skill {
  id: string,
  name?: string,
  description?: string,
  owner_type?: 'personal' | 'official' | 'team' | 'project' | 'app',
  creator_info?: { user_id?: string, name?: string },
  created_at?: Int64String,
  updated_at?: Int64String
}

export interface ListSkillsResponse {
  data: Skill[]
}

/** Values of the `x-ratelimit-*` response headers. */
export interface RateLimitInfo {
  limit?: number,
  remaining?: number,
  /** Seconds until the window resets. */
  reset?: number
}
