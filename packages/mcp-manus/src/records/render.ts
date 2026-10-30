import { toMillis } from 'manus-api';
import type { TaskEvent } from 'manus-api';
import type { BridgeResult } from '../bridge/result';
import type { TaskRecord } from './task-record';

function list(items: readonly string[]): string {
  return items.length === 0 ? '- none\n' : `${items.map((item) => `- ${item}`).join('\n')}\n`;
}

/** `report.md`: the result as the user reads it in Finder (design D14.4). */
export function renderReport(record: TaskRecord, result: BridgeResult, finalText: string | undefined): string {
  const parts = [
    `# ${record.title}\n`,
    `- Status: ${result.status}`,
    `- Task: ${result.task_url ?? result.task_id}`,
    `- Target: ${result.target}${result.working_directory ? ` (${result.working_directory})` : ''}`,
    `- Profile: ${result.agent_profile ?? 'unknown'}${result.effort ? ` / ${result.effort}` : ''}`,
    result.credits === null ? '' : `- Credits: ${result.credits}`,
    `- Client: ${record.client.name}${record.client.version ? ` ${record.client.version}` : ''}`,
    `- Created: ${record.created_at}\n`,
    `## Summary\n\n${result.summary}\n`,
    result.result ? `## Result\n\n\`\`\`json\n${JSON.stringify(result.result, null, 2)}\n\`\`\`\n` : '',
    `## Changed files\n\n${list(result.changed_files)}`,
    `## Artifacts\n\n${list(result.artifacts.map((artifact) => (artifact.local_path ?? artifact.url ? `${artifact.name}: ${artifact.local_path ?? artifact.url}` : artifact.name)))}`,
    result.open_questions.length > 0 ? `## Open questions\n\n${list(result.open_questions)}` : '',
    result.pending ? `## Pending (${result.pending.kind})\n\n${result.pending.text}\n${result.pending.options.length > 0 ? `\n${list(result.pending.options)}` : ''}` : '',
    result.notes.length > 0 ? `## Notes\n\n${list(result.notes)}` : '',
    finalText && finalText !== result.summary ? `## Final message\n\n${finalText}\n` : ''
  ];
  return `${parts.filter((part) => part !== '').join('\n')}\n`;
}

function eventTime(event: TaskEvent): string {
  const ms = toMillis(event.timestamp);
  return ms === undefined ? '' : new Date(ms).toISOString();
}

function eventBody(event: TaskEvent): string | undefined {
  switch (event.type) {
    case 'user_message':
      return event.user_message.content;
    case 'assistant_message':
      return `${event.assistant_message.delivery_kind ? `(${event.assistant_message.delivery_kind}) ` : ''}${event.assistant_message.content ?? ''}`;
    case 'status_update':
      return `${event.status_update.agent_status ?? ''} ${event.status_update.brief ?? ''}`.trim();
    case 'tool_used':
      return `${event.tool_used.tool ?? ''}: ${event.tool_used.description ?? event.tool_used.brief ?? ''}`;
    case 'structured_output_result':
      return JSON.stringify(event.structured_output_result, null, 2);
    case 'error_message':
      return event.error_message.content;
    case 'explanation':
      return event.explanation.content;
    case 'user_stop':
      return 'stopped by the user';
    default:
      return undefined;
  }
}

/** `transcript.md`: every event in order, rendered from the raw log (design D14.4). */
export function renderTranscript(record: TaskRecord, events: readonly TaskEvent[]): string {
  const lines = [`# ${record.title}\n`, `Task ${record.task_id ?? ''} ${record.task_url ?? ''}\n`];
  for (let i = 0, len = events.length; i < len; i++) {
    const body = eventBody(events[i]);
    if (body === undefined) continue;
    lines.push(`### ${eventTime(events[i])} ${events[i].type}\n\n${body}\n`);
  }
  return `${lines.join('\n')}\n`;
}
