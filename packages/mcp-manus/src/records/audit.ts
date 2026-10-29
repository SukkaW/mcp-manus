import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { BridgePaths } from '../config/paths';
import { auditDir, localIsoString, monthDirName } from './layout';
import type { TaskRecord } from './task-record';

export type AuditAction = 'task.create' | 'task.sendMessage' | 'task.confirmAction' | 'task.stop' | 'task.delete' | 'download';

/** One line per API call that changes a task (design D12, D14.1). Never the prompt or a key; never deleted automatically. */
export interface AuditEntry {
  ts: string,
  client: string,
  action: AuditAction,
  task_id: string | null,
  short_id: string,
  target: 'local' | 'sandbox',
  title: string
}

export async function appendAudit(paths: BridgePaths, client: string, action: AuditAction, record: TaskRecord, now = new Date()): Promise<void> {
  const entry: AuditEntry = { ts: localIsoString(now), client, action, task_id: record.task_id, short_id: record.short_id, target: record.target, title: record.title };
  const dir = auditDir(paths);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await appendFile(path.join(dir, `${monthDirName(now)}.jsonl`), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}
