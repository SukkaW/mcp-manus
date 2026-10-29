/* eslint-disable no-console -- CLI output */
import process from 'node:process';
import { parseArgs } from 'node:util';
import { getTask } from '../bridge/delegate';
import { resolvePaths } from '../config/paths';
import { describeError } from '../errors';
import { createContextFactory } from '../mcp/context';
import { listTasks } from '../records/task-record';

const ACTIVE_RECORD_STATUSES = new Set(['running', 'needs_input', 'needs_confirmation', 'needs_takeover']);

/** `mcp-manus sync <task_id> | --running`: refreshes local records from the API through the same path as `manus_get` (design D14.6 step 8). */
export async function runSync(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: { running: { type: 'boolean' } } });
  let taskIds: string[];
  if (values.running) {
    taskIds = [];
    const tasks = await listTasks(resolvePaths(env));
    for (let i = 0, len = tasks.length; i < len; i++) {
      const { record } = tasks[i];
      if (record.task_id !== null && ACTIVE_RECORD_STATUSES.has(record.status)) taskIds.push(record.task_id);
    }
    if (taskIds.length === 0) {
      console.log('No running tasks on record.');
      return 0;
    }
  } else if (positionals.length === 1) {
    taskIds = positionals;
  } else {
    console.error('Usage: mcp-manus sync <task_id> | --running');
    return 1;
  }

  const ctx = await createContextFactory(env)({ name: 'mcp-manus' });
  let failed = 0;
  for (let i = 0, len = taskIds.length; i < len; i++) {
    try {
      // eslint-disable-next-line no-await-in-loop -- one task at a time keeps within the poll budget
      const result = await getTask(ctx, taskIds[i], 'summary');
      console.log(`${taskIds[i]}  ${result.status}  ${result.task_dir}`);
    } catch (error) {
      failed++;
      console.error(`${taskIds[i]}  ${describeError(error)}`);
    }
  }
  return failed > 0 ? 1 : 0;
}
