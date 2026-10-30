import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { nullthrow } from 'foxts/guard';

/**
 * The guidance layer (design D13). `skills/manus-delegate/SKILL.md` is the single source of the
 * long-form guide: Claude Code and Codex load it as a skill, and `manus_help` plus `mcp-manus help`
 * serve the same text. The short texts below are the layers that cannot live in that file.
 */

export const HELP_TOPICS = ['overview', 'delegation', 'questions', 'catalog'] as const;
export type HelpTopic = typeof HELP_TOPICS[number];
export type TextTopic = Exclude<HelpTopic, 'catalog'>;

export const SKILL_NAME = 'manus-delegate';

/** L1: server instructions, loaded by Claude Code at session start (at most 4,096 characters; Codex reads the first 512 on their own). */
export const INSTRUCTIONS = 'Manus is a separate agent harness with its own large language models, MCP connectors, Computer Use, a cloud sandbox and, through Manus Desktop, control of this Mac. The manus_* tools run tasks on it the way the Codex plugin runs tasks on Codex from Claude Code: you send a self-contained brief, Manus works with its own model and tools, and the result comes back here. target=local works on this Mac (files in a working directory, desktop apps, the user\'s logged-in browser); target=sandbox works in the Manus cloud and keeps going after this session ends. Delegate work that needs a desktop or browser session, long multi-source research, generated documents, slides, images or websites, Manus connectors, or long independent jobs; keep small edits, quick lookups and tightly iterative work here, since every task costs Manus credits. Results come back as status, summary, changed_files, artifacts and, when Manus needs an answer, a pending question. Most questions go to the human with the options and your recommendation; answer yourself only when the brief, this conversation or the repository already settles it, and tell the human what you answered. manus_help topic=overview is the full guide; topic=catalog lists connector and skill IDs and the configured defaults.';

/** The Manus Project every delegated task runs in (design D9 item 1). Behavior only; output format comes from the schema (P0 F5). */
export const PROJECT_NAME = 'Manus MCP Agent Delegations';
export const PROJECT_INSTRUCTION = `Tasks in this project are delegated by a coding agent (Claude Code or Codex) working for the user. The agent reads your final answer programmatically and passes it on; the user is not watching the task.

- The task message is the whole brief. Do not assume knowledge of the user's conversation with the agent.
- Work autonomously. When the brief leaves a choice open and a reasonable assumption lets you finish, make it, state it, and continue.
- Ask only when you cannot proceed without an answer: missing access or credentials, a choice that is hard to reverse, or a destructive step the brief did not ask for. Then stop and ask one precise question, with the options you see.
- Never enter passwords, payment details or verification codes yourself; ask instead.
- When working on the user's Mac, change only files inside the working directory you were given.
- Finish with what you did, how you verified it, and what is still open.
`;

/** L5: the per-project snippet the user pastes into CLAUDE.md or AGENTS.md, brackets filled in. */
export const PROJECT_SNIPPET = `## Manus delegation
- Delegation goes through the manus_* MCP tools; follow the manus-delegate skill.
- Directories Manus may change: [list]. Everything else is off limits.
- Default target for this project: [local|sandbox].
- Always relay Manus questions about [topic] to me.
`;

const SKILL_FILE = path.join('skills', SKILL_NAME, 'SKILL.md');

/** The directory holding `skills/`: the package root, found from `dist/` (the bundle) or `src/…` (tests) alike. */
export function packageRoot(from = __dirname): string {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, SKILL_FILE))) return dir;
    if (path.dirname(dir) === dir) throw new Error(`${SKILL_FILE} not found above ${from}`);
  }
}

export const skillDir = (root = packageRoot()): string => path.join(root, 'skills', SKILL_NAME);

/** This package's version, from its own `package.json`; hosts and agents ask for it after an upgrade. */
export function packageVersion(root = packageRoot()): string {
  return (JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version;
}

export interface Skill {
  name: string,
  description: string,
  /** The markdown after the frontmatter. */
  body: string
}

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;

/** The frontmatter is two single-line scalars, so a full YAML parser is not needed. */
export function parseSkill(text: string): Skill {
  const match = FRONTMATTER.exec(text);
  if (!match) throw new Error('SKILL.md has no frontmatter');
  const fields = new Map<string, string>();
  const lines = match[1].split('\n');
  for (let i = 0, len = lines.length; i < len; i++) {
    const colon = lines[i].indexOf(':');
    if (colon > 0) fields.set(lines[i].slice(0, colon).trim(), lines[i].slice(colon + 1).trim());
  }
  const name = fields.get('name');
  const description = fields.get('description');
  if (!name || !description) throw new Error('SKILL.md frontmatter needs name and description');
  return { name, description, body: text.slice(match[0].length).trim() };
}

let cached: Skill | undefined;

export function readSkill(root?: string): Skill {
  if (root !== undefined) return parseSkill(readFileSync(path.join(skillDir(root), 'SKILL.md'), 'utf8'));
  cached ??= parseSkill(readFileSync(path.join(skillDir(), 'SKILL.md'), 'utf8'));
  return cached;
}

/** Which `##` sections of the skill each text topic returns; `overview` is the whole body. */
export const TOPIC_SECTIONS: Record<Exclude<TextTopic, 'overview'>, readonly string[]> = {
  delegation: ['Choose the target', 'Choose the working directory', 'Choose the profile and effort', 'Write the brief', 'Read the result'],
  questions: ['Questions from Manus']
};

const HEADING = /^## (.+)$/;

export function sections(body: string): Map<string, string> {
  const result = new Map<string, string>();
  let heading: string | undefined;
  let buffer: string[] = [];
  const flush = () => {
    if (heading !== undefined) result.set(heading, buffer.join('\n').trim());
  };
  const lines = body.split('\n');
  for (let i = 0, len = lines.length; i < len; i++) {
    const match = HEADING.exec(lines[i]);
    if (match) {
      flush();
      heading = match[1].trim();
      buffer = [lines[i]];
    } else {
      buffer.push(lines[i]);
    }
  }
  flush();
  return result;
}

export function helpText(topic: TextTopic, skill = readSkill()): string {
  if (topic === 'overview') return skill.body;
  const all = sections(skill.body);
  const wanted = TOPIC_SECTIONS[topic];
  const parts: string[] = [];
  for (let i = 0, len = wanted.length; i < len; i++) {
    parts.push(nullthrow(all.get(wanted[i]), `SKILL.md has no section "${wanted[i]}"`));
  }
  return parts.join('\n\n');
}
