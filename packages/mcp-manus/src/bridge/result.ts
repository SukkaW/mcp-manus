import path from 'node:path';
import { z } from 'zod';
import { AGENT_EFFORTS, AGENT_PROFILES } from 'manus-api';
import { TASK_FILES } from '../records/layout';

/** Result status of every tool (design 6.5). `stopped` means stopped by the user or by `manus_stop`. */
export const BRIDGE_STATUSES = ['completed', 'running', 'needs_input', 'needs_confirmation', 'needs_takeover', 'failed', 'stopped'] as const;
export const bridgeStatusSchema = z.enum(BRIDGE_STATUSES);
export type BridgeStatus = z.infer<typeof bridgeStatusSchema>;

export const PENDING_KINDS = ['question', 'confirmation', 'takeover'] as const;
export type PendingKind = typeof PENDING_KINDS[number];

export const pendingSchema = z.object({
  /** `status_update.status_detail.waiting_for_event_id`, needed by `manus_confirm`; null for questions. */
  event_id: z.string().nullable(),
  kind: z.enum(PENDING_KINDS),
  requires_human: z.boolean(),
  text: z.string(),
  options: z.array(z.string()),
  /** `confirm_input_schema` of a confirmation, when the API provides one. */
  input_schema: z.record(z.string(), z.unknown()).nullable()
});
export type Pending = z.infer<typeof pendingSchema>;

export const artifactSchema = z.object({
  name: z.string(),
  /** Signed download URL, valid for 48 hours. */
  url: z.string().nullable(),
  /** Set once `manus_download` has fetched the file (P4). */
  local_path: z.string().nullable()
});

export const bridgeResultSchema = z.object({
  status: bridgeStatusSchema,
  task_id: z.string(),
  task_url: z.string().nullable(),
  task_dir: z.string(),
  target: z.enum(['local', 'sandbox']),
  working_directory: z.string().nullable(),
  agent_profile: z.enum(AGENT_PROFILES).nullable(),
  effort: z.enum(AGENT_EFFORTS).nullable(),
  /** Credits the task has consumed so far; grows while it runs. null until Manus reports any. */
  credits: z.number().int().nullable(),
  summary: z.string(),
  /** The caller's structured result when `output_schema` was given. */
  result: z.record(z.string(), z.unknown()).nullable(),
  changed_files: z.array(z.string()),
  artifacts: z.array(artifactSchema),
  open_questions: z.array(z.string()),
  pending: pendingSchema.nullable(),
  notes: z.array(z.string()),
  next: z.string()
});
export type BridgeResult = z.infer<typeof bridgeResultSchema>;

export const bridgeResultListSchema = z.object({ results: z.array(bridgeResultSchema) });

const resultCountSchema = z.object({
  count: z.number().int(),
  /** Items per value of each `enum` property the caller's `output_schema` declares on the array's items. */
  by: z.record(z.string(), z.record(z.string(), z.number().int())).optional()
});
type ResultCount = z.infer<typeof resultCountSchema>;

/** What delegate, wait, get, reply and confirm return by default; the complete result is in `result_path`. */
export const taskDigestSchema = z.object({
  task_id: z.string(),
  title: z.string(),
  status: bridgeStatusSchema,
  task_url: z.string().nullable(),
  summary: z.string(),
  pending: pendingSchema.nullable(),
  /** One entry per top-level array of `result`; null without `output_schema`. */
  result_counts: z.record(z.string(), resultCountSchema).nullable(),
  changed_file_count: z.number().int(),
  artifact_count: z.number().int(),
  notes: z.array(z.string()),
  /** `result.json` of the latest settled round; null while the task runs. */
  result_path: z.string().nullable()
});
export type TaskDigest = z.infer<typeof taskDigestSchema>;

export const taskDigestListSchema = z.object({
  /** task_ids that are no longer running, in input order. */
  settled: z.array(z.string()),
  results: z.array(taskDigestSchema)
});

export function nextHint(status: BridgeStatus): string {
  switch (status) {
    case 'running':
      return 'Still running. Call manus_wait or manus_get with this task_id.';
    case 'needs_input':
      return 'Answer with manus_reply(task_id, message). Relay the question to the human first when pending.requires_human is true.';
    case 'needs_confirmation':
      return 'Show pending to the human, then call manus_confirm(task_id, event_id, decision).';
    case 'needs_takeover':
      return 'The human must act in the Manus app or Manus Desktop. Call manus_get afterwards.';
    case 'completed':
      return 'Done. Verify changed_files yourself; the full answer is in report.md inside task_dir.';
    case 'failed':
      return 'Not completed. Read summary, then continue with manus_reply or start a new manus_delegate.';
    case 'stopped':
      return 'Stopped. Continue it with manus_reply, or start a new manus_delegate.';
    default:
      return '';
  }
}

const TRUNCATED = '\n…[truncated; full text in report.md]';
const MAX_CAP_ROUNDS = 5;

/** Keeps the serialized result under `maxChars` by shortening `summary` first (design D9 item 3). */
export function capResult<T extends { summary: string }>(result: T, maxChars: number): T {
  let serialized = JSON.stringify(result).length;
  if (serialized <= maxChars) return result;
  // JSON escaping makes the serialized summary longer than the string, so converge in a few rounds.
  let keep = result.summary.length;
  let candidate = result;
  for (let round = 0; round < MAX_CAP_ROUNDS && serialized > maxChars && keep > 0; round++) {
    keep = Math.max(0, keep - (serialized - maxChars) - (round === 0 ? TRUNCATED.length : 0));
    candidate = { ...result, summary: result.summary.slice(0, keep) + TRUNCATED };
    serialized = JSON.stringify(candidate).length;
  }
  return candidate;
}

const DIGEST_SUMMARY_CHARS = 500;
const DIGEST_TRUNCATED = '…[truncated; full text in result_path]';

function resultCounts(result: Record<string, unknown> | null, outputSchema: Record<string, unknown> | null): Record<string, ResultCount> | null {
  if (!result) return null;
  const properties = outputSchema?.properties as Record<string, { items?: { properties?: Record<string, { enum?: unknown }> } }> | undefined;
  const counts: Record<string, ResultCount> = {};
  const keys = Object.keys(result);
  for (let k = 0, keysLen = keys.length; k < keysLen; k++) {
    const key = keys[k];
    const value = result[key];
    if (!Array.isArray(value)) continue;
    const entry: ResultCount = { count: value.length };
    const itemProperties = properties?.[key]?.items?.properties;
    if (itemProperties) {
      const fields = Object.keys(itemProperties);
      for (let f = 0, fieldsLen = fields.length; f < fieldsLen; f++) {
        const field = fields[f];
        if (!Array.isArray(itemProperties[field].enum)) continue;
        const tally: Record<string, number> = {};
        for (let i = 0, len = value.length; i < len; i++) {
          const item: unknown = value[i];
          if (item === null || typeof item !== 'object') continue;
          const label = String((item as Record<string, unknown>)[field]);
          tally[label] = (tally[label] ?? 0) + 1;
        }
        (entry.by ??= {})[field] = tally;
      }
    }
    counts[key] = entry;
  }
  return counts;
}

export function digestOf(result: BridgeResult, title: string, outputSchema: Record<string, unknown> | null): TaskDigest {
  return {
    task_id: result.task_id,
    title,
    status: result.status,
    task_url: result.task_url,
    summary: result.summary.length > DIGEST_SUMMARY_CHARS ? result.summary.slice(0, DIGEST_SUMMARY_CHARS) + DIGEST_TRUNCATED : result.summary,
    pending: result.pending,
    result_counts: resultCounts(result.result, outputSchema),
    changed_file_count: result.changed_files.length,
    artifact_count: result.artifacts.length,
    notes: result.notes,
    result_path: result.status === 'running' ? null : path.join(result.task_dir, TASK_FILES.result)
  };
}
