/* eslint-disable no-console -- CLI output */
import process from 'node:process';
import { catalog } from '../bridge/delegate';
import { HELP_TOPICS, helpText } from '../guidance';
import type { HelpTopic } from '../guidance';
import { createContextFactory } from '../mcp/context';

/** `mcp-manus help <topic>`: the same text and catalog the `manus_help` tool returns (design D1, D13 L3). */
export async function runHelp(topic: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (topic === undefined || !(HELP_TOPICS as readonly string[]).includes(topic)) {
    console.error(`${topic === undefined ? 'Missing topic' : `Unknown topic "${topic}"`}. Topics: ${HELP_TOPICS.join(', ')}.`);
    return 1;
  }
  if (topic !== 'catalog') {
    console.log(helpText(topic as Exclude<HelpTopic, 'catalog'>));
    return 0;
  }
  const ctx = await createContextFactory(env)({ name: 'mcp-manus' });
  console.log(JSON.stringify(await catalog(ctx), null, 2));
  return 0;
}
