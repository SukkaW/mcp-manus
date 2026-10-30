/* eslint-disable no-console -- CLI output */
import process from 'node:process';
import { getTask } from '../bridge/delegate';
import { resolvePaths } from '../config/paths';
import { describeError } from '../errors';
import { createContextFactory } from '../mcp/context';
import { listTasks } from '../records/task-record';

const ACTIVE_RECORD_STATUSES = new Set(['running', 'needs_input', 'needs_confirmation', 'needs_takeover']);

/** `mcp-manus sync <task_id> | --running` (no task_id): refreshes local records from the API through the same path as `manus_get` (design D14.6 step 8). */
export async function runSync(taskId: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let taskIds: string[];
  if (taskId === undefined) {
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
  } else {
    taskIds = [taskId];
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
