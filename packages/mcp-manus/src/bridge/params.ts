import { z } from 'zod';
import { AGENT_EFFORTS, AGENT_PROFILES } from 'manus-api';
import { MAX_WAIT_SECONDS } from '../config/config';
import { HELP_TOPICS } from '../guidance';
import { MAX_RESULT_SCHEMA_DEPTH } from './envelope';

/** Tool inputs (design 6.4). Descriptions are the only documentation the model sees for each argument. */

const agentProfile = z.enum(AGENT_PROFILES).optional().describe('lite for simple, clearly specified tasks; standard (default) for most work; max for hard problems.');
const effort = z.enum(AGENT_EFFORTS).optional().describe('Thinking effort, only with agent_profile max (passing effort alone implies max). medium < high < extra (Manus default) < ultra (slowest, most credits).');
const waitSeconds = z.number().int().min(0).max(MAX_WAIT_SECONDS).optional().describe('How long to wait for the task to finish before returning status running. 0 returns right away. Default from config, normally 600.');
const taskId = z.string().min(1).describe('The task_id returned by manus_delegate.');
const attachments = z.array(z.string()).max(20).optional().describe('Absolute paths of files on this Mac to give Manus. They are uploaded to the task (Manus keeps them 48 hours); local tasks also get the paths, so Manus can read the live copies. Files in defaults.attachments of the config, and MANUS.md or AGENTS.md in working_directory or its repository root, are added on their own; do not list them.');

export const delegateInputSchema = z.object({
  prompt: z.string().min(1).describe('Self-contained task description: goal, constraints, acceptance criteria and the expected output. Manus does not see this conversation.'),
  title: z.string().min(1).max(120).optional().describe('Short task title. Defaults to the first line of prompt. Also names the local task directory.'),
  target: z.enum(['local', 'sandbox']).optional().describe('local: Manus works on this Mac (local files, desktop apps, Computer Use, your logged-in sessions). sandbox: Manus works in its cloud sandbox, keeps going when this Mac sleeps. Default from config.'),
  working_directory: z.string().optional().describe('Absolute path of an existing directory Manus works in. local only. Omit to get an isolated per-task workspace.'),
  isolation: z.enum(['shared', 'worktree']).optional().describe('shared (default) works directly in working_directory. worktree checks out a new branch manus/<id> of that repository into a git worktree under task_dir and works there; working_directory must be inside a git repository.'),
  agent_profile: agentProfile,
  effort,
  output_schema: z.record(z.string(), z.unknown()).optional().describe(`JSON Schema for the structured result returned in result. Manus subset: root type object, every property listed in required, additionalProperties false, nullable fields via type arrays such as ["string", "null"], no pattern/min/max keywords, at most ${MAX_RESULT_SCHEMA_DEPTH} nesting levels.`),
  attachments,
  connectors: z.array(z.string()).optional().describe('Connector IDs to enable, from manus_help topic=catalog.'),
  enable_skills: z.array(z.string()).optional().describe('Skill IDs Manus may use, from manus_help topic=catalog.'),
  force_skills: z.array(z.string()).optional().describe('Skill IDs Manus must use.'),
  task_references: z.array(z.string().length(22)).max(20).optional().describe('Up to 20 earlier Manus task IDs the agent may consult.'),
  locale: z.string().optional().describe('Output language, e.g. en or zh-CN. Default: the Manus account setting.'),
  share_visibility: z.enum(['private', 'team', 'public']).optional().describe('Who can open the task in Manus. Default private.'),
  wait_seconds: waitSeconds
});
export type DelegateInput = z.infer<typeof delegateInputSchema>;

export const waitInputSchema = z.object({
  task_ids: z.array(taskId).min(1).max(8).describe('Tasks to wait for, at most 8.'),
  mode: z.enum(['any', 'all']).default('any').describe('any: return as soon as one task needs attention. all: wait until every task does, or the time runs out.'),
  wait_seconds: waitSeconds
});
export type WaitInput = z.infer<typeof waitInputSchema>;

export const getInputSchema = z.object({
  task_id: taskId,
  detail: z.enum(['digest', 'summary', 'full']).default('digest').describe('digest: status, a short summary, the pending question, counts and result_path, the file with the complete result. summary: the whole result object inline. full: also the complete final message text.')
});
export type GetInput = z.infer<typeof getInputSchema>;

export const replyInputSchema = z.object({
  task_id: taskId,
  message: z.string().min(1).describe('Your answer to the pending question, or a follow-up instruction for the same task.'),
  attachments,
  agent_profile: agentProfile,
  effort,
  wait_seconds: waitSeconds
});
export type ReplyInput = z.infer<typeof replyInputSchema>;

export const confirmInputSchema = z.object({
  task_id: taskId,
  event_id: z.string().min(1).describe('pending.event_id from the result that reported needs_confirmation.'),
  decision: z.enum(['approve', 'reject']).describe('approve runs the pending action; reject tells Manus to skip it and continue.'),
  input: z.record(z.string(), z.unknown()).optional().describe('Input for the action, shaped like pending.input_schema. Omit for a plain confirmation.'),
  wait_seconds: waitSeconds
});
export type ConfirmInput = z.infer<typeof confirmInputSchema>;

export const stopInputSchema = z.object({ task_id: taskId });
export type StopInput = z.infer<typeof stopInputSchema>;

export const deleteInputSchema = z.object({ task_id: taskId });
export type DeleteInput = z.infer<typeof deleteInputSchema>;

export const downloadInputSchema = z.object({
  task_id: taskId,
  dest_dir: z.string().optional().describe('Absolute path of an existing directory to download into. Default: outputs/ inside task_dir.'),
  names: z.array(z.string().min(1)).min(1).optional().describe('Which artifacts, by artifacts[].name. Default: all of them.')
});
export type DownloadInput = z.infer<typeof downloadInputSchema>;

export const helpInputSchema = z.object({
  topic: z.enum(HELP_TOPICS).describe('overview: the whole guide (when to delegate, targets, profiles, briefs, questions, results). delegation: the target, working directory, profile, brief and result sections. questions: who answers a question from Manus. catalog: connector IDs, skill IDs, agent profiles, efforts, the configured defaults and whether target=local is available.')
});
export type HelpInput = z.infer<typeof helpInputSchema>;
