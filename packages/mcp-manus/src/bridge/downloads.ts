import type { Buffer } from 'node:buffer';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { falseFn, trueFn } from 'foxts/noop';
import { ManusApiError, outputAttachments } from 'manus-api';
import type { ManusClient, TaskAttachment, TaskEvent } from 'manus-api';
import { BridgeError, describeError } from '../errors';
import { TASK_FILES } from '../records/layout';
import type { TaskOutputsRecord, TaskRecord } from '../records/task-record';

const UNSAFE_NAME = /[\p{Cc}/\\]+/gu;
const LEADING_DOTS = /^\.+/;
const BYTES_PER_MB = 1024 * 1024;
/** `artifact.list` has no task filter (P0 T9); the fallback reads the newest pages only. */
const FALLBACK_PAGES = 5;
const FALLBACK_PAGE_SIZE = 100;

/** Basename only, no control characters or separators, no leading dot; an empty name becomes `attachment-<n>`. */
export function safeFileName(attachment: TaskAttachment, index: number): string {
  const raw = attachment.filename ?? (attachment.path === undefined ? '' : path.posix.basename(attachment.path));
  const cleaned = path.basename(raw).replaceAll(UNSAFE_NAME, '_').replace(LEADING_DOTS, '_').trim();
  return cleaned || `attachment-${index + 1}`;
}

const exists = (file: string): Promise<boolean> => stat(file).then(trueFn).catch(falseFn);

/** Never overwrites: `name.ext`, then `name-2.ext`, `name-3.ext`, and so on. A name whose `.part` exists is taken too: another download may be writing it. */
async function freePath(dir: string, name: string): Promise<string> {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n++) {
    const candidate = path.join(dir, n === 1 ? name : `${stem}-${n}${ext}`);
    // eslint-disable-next-line no-await-in-loop -- probes names in order
    if (!(await exists(candidate)) && !(await exists(`${candidate}.part`))) return candidate;
  }
}

class BudgetExceededError extends Error {
  override readonly name = 'BudgetExceededError';
}

type DownloadClient = Pick<ManusClient, 'downloadFromUrl'>;

/**
 * Streams one artifact to `dest` through a `.part` file. `maxBytes` caps the body: a known
 * content length is checked first, an unknown one is cut off while streaming, and the partial
 * file is removed either way.
 */
export async function downloadTo(client: DownloadClient, url: string, dest: string, maxBytes?: number, signal?: AbortSignal): Promise<number> {
  const res = await client.downloadFromUrl(url, signal);
  const header = res.headers.get('content-length');
  const length = header === null ? undefined : Number(header);
  if (maxBytes !== undefined && length !== undefined && Number.isFinite(length) && length > maxBytes) {
    await res.body?.cancel();
    throw new BudgetExceededError(`${length} bytes`);
  }
  if (!res.body) throw new BridgeError(`The download of ${path.basename(dest)} returned no body.`);

  const part = `${dest}.part`;
  let bytes = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (maxBytes !== undefined && bytes > maxBytes) callback(new BudgetExceededError(`more than ${maxBytes} bytes`));
      else callback(null, chunk);
    }
  });
  try {
    await pipeline(res.body, meter, createWriteStream(part, { flags: 'wx', mode: 0o600 }), { signal });
    await rename(part, dest);
  } catch (error) {
    // EEXIST: the `.part` was already there, so it belongs to another download and is left alone.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') await rm(part, { force: true });
    throw error;
  }
  return bytes;
}

export interface DownloadOutcome {
  outputs: TaskOutputsRecord,
  notes: string[]
}

/** A copy: `removeAddedOutputs` compares it with the record's own lists. */
const emptyOutputs = (record: TaskRecord): TaskOutputsRecord => ({ files: [...record.outputs?.files ?? []], skipped: [...record.outputs?.skipped ?? []] });

/**
 * A later turn may reuse a file name, so an attachment with a `file_uid` matches only that uid. Skipped entries
 * recorded before uids were stored have none, so such an artifact is tried once more.
 */
function sameArtifact(entry: { name: string, file_uid: string | null }, uid: string | null, name: string): boolean {
  return uid === null ? entry.name === name : entry.file_uid === uid;
}

/** Deletes the files a download pass added to `before`, for a pass whose record write never happened: unlisted, they would be fetched again under another name. */
export async function removeAddedOutputs(dir: string, before: TaskOutputsRecord | null, after: TaskOutputsRecord): Promise<void> {
  const kept = new Set<string>();
  for (let i = 0, len = before?.files.length ?? 0; i < len; i++) kept.add(before!.files[i].local_path);
  for (let i = 0, len = after.files.length; i < len; i++) {
    // eslint-disable-next-line no-await-in-loop -- a handful of files
    if (!kept.has(after.files[i].local_path)) await rm(path.resolve(dir, after.files[i].local_path), { force: true });
  }
}

/**
 * Downloads the final answer's attachments into `outputs/` under the per-task budget. Files
 * already fetched or skipped are left alone, so repeated syncs cost nothing (design D5, D14.6).
 * Files cut off by `signal` are not recorded, so the next sync fetches them.
 */
export async function autoDownload(client: DownloadClient, dir: string, record: TaskRecord, events: readonly TaskEvent[], maxMb: number, signal?: AbortSignal): Promise<DownloadOutcome> {
  const outputs = emptyOutputs(record);
  const notes: string[] = [];
  const known = [...outputs.files, ...outputs.skipped];
  let used = 0;
  for (let i = 0, len = outputs.files.length; i < len; i++) used += outputs.files[i].bytes;

  const budget = maxMb * BYTES_PER_MB;
  const outputsDir = path.join(dir, TASK_FILES.outputs);
  const attachments = outputAttachments(events);
  for (let i = 0, len = attachments.length; i < len; i++) {
    const attachment = attachments[i];
    const name = safeFileName(attachment, i);
    const uid = attachment.file_uid ?? null;
    if (known.some((entry) => sameArtifact(entry, uid, name))) continue;
    if (!attachment.url) {
      outputs.skipped.push({ name, reason: 'the final message carries no download link', file_uid: uid });
      continue;
    }
    if (signal?.aborted) {
      notes.push(`${name} was not downloaded within this call; manus_get downloads it.`);
      continue;
    }
    // eslint-disable-next-line no-await-in-loop -- sequential downloads share one budget
    await mkdir(outputsDir, { recursive: true, mode: 0o700 });
    // eslint-disable-next-line no-await-in-loop -- see above
    const dest = await freePath(outputsDir, name);
    try {
      // eslint-disable-next-line no-await-in-loop -- see above
      const bytes = await downloadTo(client, attachment.url, dest, budget - used, signal);
      used += bytes;
      outputs.files.push({ name, local_path: path.relative(dir, dest), bytes, file_uid: uid });
    } catch (error) {
      if (signal?.aborted) {
        notes.push(`${name} was not downloaded within this call; manus_get downloads it.`);
        continue;
      }
      const reason = error instanceof BudgetExceededError ? `over the ${maxMb} MB auto-download budget` : describeError(error);
      outputs.skipped.push({ name, reason, file_uid: uid });
      notes.push(`${name} was not downloaded (${reason}); fetch it with manus_download.`);
    }
  }
  return { outputs, notes };
}

export interface DownloadRequest {
  names?: readonly string[],
  /** A validated absolute directory; default `outputs/` in the task directory. */
  destDir?: string
}

type ArtifactClient = Pick<ManusClient, 'downloadFromUrl' | 'artifactList'>;

/** `manus_download`: fetches the requested artifacts with no budget, never overwriting (design D8). */
export async function downloadArtifacts(client: ArtifactClient, dir: string, record: TaskRecord, events: readonly TaskEvent[], request: DownloadRequest): Promise<DownloadOutcome> {
  const outputs = emptyOutputs(record);
  const notes: string[] = [];
  const named = outputAttachments(events).map((attachment, i) => ({ attachment, name: safeFileName(attachment, i) }));
  let selected = named;
  if (request.names) {
    selected = [];
    for (let i = 0, len = request.names.length; i < len; i++) {
      const wanted = request.names[i];
      const match = named.find((entry) => entry.name === wanted || entry.attachment.filename === wanted);
      if (!match) throw new BridgeError(`No artifact named "${wanted}". Available: ${named.map((entry) => entry.name).join(', ') || 'none'}.`);
      selected.push(match);
    }
  }
  if (selected.length === 0) {
    notes.push('This task has no artifacts to download.');
    return { outputs, notes };
  }

  const destDir = request.destDir ?? path.join(dir, TASK_FILES.outputs);
  await mkdir(destDir, { recursive: true, mode: 0o700 });
  for (let i = 0, len = selected.length; i < len; i++) {
    const { attachment, name } = selected[i];
    // eslint-disable-next-line no-await-in-loop -- sequential downloads
    const dest = await freePath(destDir, name);
    try {
      // eslint-disable-next-line no-await-in-loop -- see above
      const bytes = await downloadWithFallback(client, record.task_id!, attachment, dest);
      outputs.files.push({
        name,
        local_path: dest.startsWith(`${dir}${path.sep}`) ? path.relative(dir, dest) : dest,
        bytes,
        file_uid: attachment.file_uid ?? null
      });
      outputs.skipped = outputs.skipped.filter((entry) => !sameArtifact(entry, attachment.file_uid ?? null, name));
    } catch (error) {
      notes.push(`${name} could not be downloaded: ${describeError(error)}`);
    }
  }
  return { outputs, notes };
}

/** The message's signed link first; when it is missing or refused, `artifact.list` supplies a fresh one. */
async function downloadWithFallback(client: ArtifactClient, taskId: string, attachment: TaskAttachment, dest: string): Promise<number> {
  if (attachment.url) {
    try {
      return await downloadTo(client, attachment.url, dest);
    } catch (error) {
      if (!(error instanceof ManusApiError)) throw error;
    }
  }
  const fresh = await freshArtifactUrl(client, taskId, attachment);
  if (!fresh) throw new BridgeError('no valid download link (the message link was refused and artifact.list has no entry for it)');
  return downloadTo(client, fresh, dest);
}

async function freshArtifactUrl(client: Pick<ManusClient, 'artifactList'>, taskId: string, attachment: TaskAttachment): Promise<string | undefined> {
  let cursor: string | undefined;
  for (let page = 0; page < FALLBACK_PAGES; page++) {
    // eslint-disable-next-line no-await-in-loop -- cursor pagination
    const list = await client.artifactList({ limit: FALLBACK_PAGE_SIZE, cursor });
    for (let i = 0, len = list.data.length; i < len; i++) {
      const artifact = list.data[i];
      if (artifact.task_id === taskId && artifact.url && artifact.filename === attachment.filename) return artifact.url;
    }
    if (!list.has_more || !list.next_cursor) return undefined;
    cursor = list.next_cursor;
  }
  return undefined;
}

/** Absolute path of the newest copy of a downloaded artifact, else null. */
export function localPathOf(dir: string, outputs: TaskOutputsRecord | null | undefined, attachment: TaskAttachment, name: string): string | null {
  if (!outputs) return null;
  const uid = attachment.file_uid ?? null;
  const match = outputs.files.findLast((file) => sameArtifact(file, uid, name));
  return match ? path.resolve(dir, match.local_path) : null;
}
