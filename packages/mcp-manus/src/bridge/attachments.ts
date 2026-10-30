import { openAsBlob } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { wait } from 'foxts/wait';
import type { ContentPart, ManusClient } from 'manus-api';
import { BridgeError } from '../errors';
import type { RecordedAttachment } from '../records/task-record';

export interface ResolvedAttachment {
  path: string,
  bytes: number,
  /** Where the file came from when not from the call itself (design D5). */
  source?: RecordedAttachment['source']
}

/** Absolute paths of existing regular files, resolved like `working_directory` (design 6.4). `label` names the list in errors. */
export async function resolveAttachments(paths: readonly string[], label = 'attachments'): Promise<ResolvedAttachment[]> {
  const resolved: ResolvedAttachment[] = [];
  for (let i = 0, len = paths.length; i < len; i++) {
    const given = paths[i];
    if (!path.isAbsolute(given)) throw new BridgeError(`${label}[${i}] must be an absolute path, got "${given}".`);
    let real: string;
    try {
      // eslint-disable-next-line no-await-in-loop -- checked in order so the error names one path
      real = await realpath(given);
    } catch (error) {
      throw new BridgeError(`${label}[${i}] does not exist: ${given}`, { cause: error });
    }
    // eslint-disable-next-line no-await-in-loop -- see above
    const info = await stat(real);
    if (!info.isFile()) throw new BridgeError(`${label}[${i}] is not a file: ${given}`);
    resolved.push({ path: real, bytes: info.size });
  }
  return resolved;
}

/** Rules files Manus should read, Manus-specific ones first; `CLAUDE.md` and other vendor files stay out (design D5). */
export const RULES_FILES = ['MANUS.md', 'AGENTS.md'] as const;

/** The rules files present in the working directory and at the repository root, in `RULES_FILES` order. */
export async function findRulesFiles(dirs: readonly string[]): Promise<ResolvedAttachment[]> {
  const found: ResolvedAttachment[] = [];
  const seen = new Set<string>();
  for (let n = 0, nlen = RULES_FILES.length; n < nlen; n++) {
    for (let i = 0, len = dirs.length; i < len; i++) {
      const candidate = path.join(dirs[i], RULES_FILES[n]);
      try {
        // eslint-disable-next-line no-await-in-loop -- four candidates at most
        const real = await realpath(candidate);
        // eslint-disable-next-line no-await-in-loop -- see above
        const info = await stat(real);
        if (info.isFile() && !seen.has(real)) {
          seen.add(real);
          found.push({ path: real, bytes: info.size, source: 'rules' });
        }
      } catch {
        // not present here
      }
    }
  }
  return found;
}

/** The call's files first, then the configured defaults, then the rules files; a path given twice is sent once. */
export function mergeAttachments(...lists: ReadonlyArray<readonly ResolvedAttachment[]>): ResolvedAttachment[] {
  const merged: ResolvedAttachment[] = [];
  const seen = new Set<string>();
  for (let i = 0, len = lists.length; i < len; i++) {
    const list = lists[i];
    for (let j = 0, jlen = list.length; j < jlen; j++) {
      if (seen.has(list[j].path)) continue;
      seen.add(list[j].path);
      merged.push(list[j]);
    }
  }
  return merged;
}

export interface UploadedAttachment extends RecordedAttachment {
  part: ContentPart
}

/** `file.detail` is read this many times, a second apart, before an upload counts as failed. */
const READY_CHECKS = 3;
const READY_DELAY_MS = 1000;

type UploadClient = Pick<ManusClient, 'fileUpload' | 'uploadToUrl' | 'fileDetail'>;

/**
 * Uploads one file at a time right before the task call: the presigned URL lives 180 s and the
 * file 48 h (P0 T10). Only a file reported `uploaded` is attached to the message.
 */
export async function uploadAttachments(client: UploadClient, files: readonly ResolvedAttachment[], sleep: (ms: number) => Promise<void> = wait): Promise<UploadedAttachment[]> {
  const uploaded: UploadedAttachment[] = [];
  for (let i = 0, len = files.length; i < len; i++) {
    const file = files[i];
    const filename = path.basename(file.path);
    // eslint-disable-next-line no-await-in-loop -- one upload at a time
    const created = await client.fileUpload(filename);
    // eslint-disable-next-line no-await-in-loop -- see above
    await client.uploadToUrl(created.upload_url, await openAsBlob(file.path));
    // eslint-disable-next-line no-await-in-loop -- see above
    await waitUntilUploaded(client, created.file.id, filename, sleep);
    uploaded.push({ path: file.path, file_id: created.file.id, bytes: file.bytes, part: { type: 'file', file_id: created.file.id, filename } });
  }
  return uploaded;
}

async function waitUntilUploaded(client: Pick<ManusClient, 'fileDetail'>, fileId: string, filename: string, sleep: (ms: number) => Promise<void>): Promise<void> {
  for (let check = 1; ; check++) {
    // eslint-disable-next-line no-await-in-loop -- readiness poll
    const { file } = await client.fileDetail(fileId);
    if (file.status === 'uploaded') return;
    if (file.status === 'error' || file.status === 'deleted' || check >= READY_CHECKS) {
      throw new BridgeError(`Upload of ${filename} did not finish (status ${file.status ?? 'unknown'}${file.error_message ? `: ${file.error_message}` : ''}).`);
    }
    // eslint-disable-next-line no-await-in-loop -- readiness poll
    await sleep(READY_DELAY_MS);
  }
}

/** Sandbox messages carry the files as content parts (design D5). */
export function withFileParts(prompt: string, uploaded: readonly UploadedAttachment[]): ContentPart[] {
  const parts: ContentPart[] = [{ type: 'text', text: prompt }];
  for (let i = 0, len = uploaded.length; i < len; i++) parts.push(uploaded[i].part);
  return parts;
}

/**
 * Local tasks also get the paths: the upload lands outside the working directory (P0 T10b), while the paths
 * point at the live copies. The upload is what survives when Manus moves the task to another machine.
 */
export function withLocalPaths(prompt: string, files: readonly ResolvedAttachment[]): string {
  return `${prompt}\n\nAttached files on this Mac (read them from these paths):\n${files.map((file) => `- ${file.path}`).join('\n')}`;
}
