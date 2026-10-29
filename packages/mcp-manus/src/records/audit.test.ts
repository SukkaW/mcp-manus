import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { wait } from 'foxts/wait';
import { resolvePaths } from '../config/paths';
import type { BridgePaths } from '../config/paths';
import { appendAudit } from './audit';
import { auditDir, logsDir } from './layout';
import { createLogger, logFileName, pruneLogs } from './logs';
import { newTaskRecord } from './task-record';

describe('records/audit and logs', () => {
  let root: string;
  let paths: BridgePaths;

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'mcp-manus-audit-'));
    paths = resolvePaths({ MANUS_MCP_ROOT: root });
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('appends one audit line per action into the month file, without the prompt', async () => {
    const record = newTaskRecord({
      short_id: 'ab12cd', title: 'Research X', client: { name: 'claude', version: null }, created_at: '2026-10-30T01:00:00+08:00',
      target: 'sandbox', working_directory: null, isolation: 'shared', agent_profile: { requested: 'standard', actual: null }, effort: { requested: null, actual: null }, output_schema: null
    });
    record.task_id = 'T1';
    const now = new Date(2026, 9, 30, 1, 2, 3);
    await appendAudit(paths, 'Claude', 'task.create', record, now);
    await appendAudit(paths, 'Claude', 'task.stop', record, now);
    const lines = (await readFile(path.join(auditDir(paths), '2026-10.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({ ts: lines[0].ts, client: 'Claude', action: 'task.create', task_id: 'T1', short_id: 'ab12cd', target: 'sandbox', title: 'Research X' });
    expect(lines[1].action).toEqual('task.stop');
  });

  it('writes run log lines to the day file, echoes errors to stderr and prunes files older than 14 days', async () => {
    const stderr: string[] = [];
    const log = createLogger(paths, (line) => stderr.push(line));
    log.info('manus_get ok completed T1 in 12 ms');
    log.error('manus_stop failed: boom');
    // Writes are queued; a later info line flushes behind the earlier ones.
    await wait(50);
    const today = logFileName(new Date());
    const text = await readFile(path.join(logsDir(paths), today), 'utf8');
    expect(text).toInclude(' INFO manus_get ok completed T1 in 12 ms\n');
    expect(text).toInclude(' ERROR manus_stop failed: boom\n');
    expect(stderr).toEqual(['[mcp-manus] manus_stop failed: boom']);

    await mkdir(logsDir(paths), { recursive: true });
    await writeFile(path.join(logsDir(paths), '2026-01-01.log'), 'old\n');
    await writeFile(path.join(logsDir(paths), 'notes.txt'), 'keep\n');
    const removed = await pruneLogs(paths, new Date(2026, 9, 30));
    expect(removed).toEqual(['2026-01-01.log']);
    expect((await readdir(logsDir(paths))).sort()).toEqual([today, 'notes.txt'].sort());
  });
});
