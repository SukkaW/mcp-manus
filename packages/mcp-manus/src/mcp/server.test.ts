import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { ManusClient } from 'manus-api';
import { FakeManus, fakeTimers } from '../../test/fake-manus';
import type { BridgeContext } from '../bridge/delegate';
import { defaultConfig } from '../config/config';
import { resolvePaths } from '../config/paths';
import { packageVersion } from '../guidance';
import { clientLabel } from './context';
import type { McpClientInfo } from './context';
import { normalizeClientName } from '../records/layout';
import { createServer } from './server';

describe('mcp/server', () => {
  let root: string;
  let fake: FakeManus;
  let client: Client;
  let seenClientInfo: McpClientInfo | undefined;
  const logLines: string[] = [];
  let server: ReturnType<typeof createServer>;

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'mcp-manus-server-'));
    fake = new FakeManus();
    const config = defaultConfig();
    config.device_id = null;
    const getContext = (clientInfo: McpClientInfo | undefined): Promise<BridgeContext> => {
      seenClientInfo = clientInfo;
      const clientName = normalizeClientName(clientInfo?.name);
      return Promise.resolve({
        config,
        paths: resolvePaths({ MANUS_MCP_ROOT: root }),
        client: new ManusClient({ getApiKey: () => 'test-key', fetch: fake.fetch }),
        env: {},
        clientName,
        clientVersion: clientInfo?.version ?? null,
        clientLabel: clientLabel(clientName, clientInfo?.name),
        log: { info: (message) => logLines.push(`INFO ${message}`), error: (message) => logLines.push(`ERROR ${message}`) },
        timers: fakeTimers()
      });
    };

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    server = createServer({ getContext });
    await server.connect(serverTransport);
    client = new Client({ name: 'claude-code', version: '2.1.311' });
    await client.connect(clientTransport);
  });

  after(async () => {
    await client.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  it('lists the nine tools; the async-capable ones carry no output schema', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(['manus_confirm', 'manus_delegate', 'manus_delete', 'manus_download', 'manus_get', 'manus_help', 'manus_reply', 'manus_stop', 'manus_wait']);
    const delegate = tools.find((tool) => tool.name === 'manus_delegate')!;
    expect(Object.keys((delegate.inputSchema as { properties: Record<string, unknown> }).properties)).toInclude('prompt');
    expect(delegate.outputSchema).toEqual(undefined);
    expect(tools.find((tool) => tool.name === 'manus_get')!.outputSchema).not.toEqual(undefined);
  });

  it('returns the catalog', async () => {
    const result = await client.callTool({ name: 'manus_help', arguments: { topic: 'catalog' } });
    expect(result.isError).not.toEqual(true);
    const catalog = result.structuredContent as { connectors: Array<{ id: string }>, skills: Array<{ id: string }>, local_target_available: boolean, version: string };
    expect(catalog.connectors[0].id).toEqual('gmail');
    expect(catalog.skills[0].id).toEqual('skill-1');
    expect(catalog.local_target_available).toEqual(false);
    expect(catalog.version).toEqual(packageVersion());
    expect(client.getInstructions() ?? '').toInclude(`This server is mcp-manus ${packageVersion()}.`);
  });

  it('returns the guide topics as text without touching the API', async () => {
    const calls = fake.requests.length;
    const overview = await client.callTool({ name: 'manus_help', arguments: { topic: 'overview' } });
    expect(overview.isError).not.toEqual(true);
    expect(overview.structuredContent).toEqual(undefined);
    expect((overview.content as Array<{ type: string, text: string }>)[0].text.startsWith('# Working with Manus')).toEqual(true);
    const questions = await client.callTool({ name: 'manus_help', arguments: { topic: 'questions' } });
    expect((questions.content as Array<{ text: string }>)[0].text.startsWith('## Questions from Manus')).toEqual(true);
    expect(fake.requests.length).toEqual(calls);
  });

  it('delegates a task and identifies the client in the title', async () => {
    const result = await client.callTool({ name: 'manus_delegate', arguments: { prompt: 'Say OK', target: 'sandbox', wait_seconds: 0 } });
    expect(result.isError).not.toEqual(true);
    const value = result.structuredContent as { status: string, task_id: string, next: string };
    expect(value.status).toEqual('running');
    expect(value.task_id.startsWith('task')).toEqual(true);
    expect(seenClientInfo?.name).toEqual('claude-code');
    const create = fake.requests.find((request) => request.pathname === '/v2/task.create')!;
    expect(create.body!.title).toEqual('[Claude] Say OK');
    expect((result.content as Array<{ type: string, text: string }>)[0].text).toInclude('"status": "running"');

    const got = await client.callTool({ name: 'manus_get', arguments: { task_id: value.task_id } });
    expect((got.structuredContent as { status: string }).status).toEqual('completed');
    // The run log names the tool, outcome and task, never the prompt (design D12).
    expect(logLines.some((line) => line.startsWith(`INFO manus_delegate ok running ${value.task_id} in `))).toEqual(true);
    expect(logLines.some((line) => line.startsWith(`INFO manus_get ok completed ${value.task_id} in `))).toEqual(true);
    expect(logLines.join('\n')).not.toInclude('Say OK');

    const deleted = await client.callTool({ name: 'manus_delete', arguments: { task_id: value.task_id } });
    expect(deleted.structuredContent).toEqual({ task_id: value.task_id, deleted: true, already_gone: false, task_dir: (got.structuredContent as { task_dir: string }).task_dir });
    const again = await client.callTool({ name: 'manus_delete', arguments: { task_id: value.task_id } });
    expect((again.structuredContent as { already_gone: boolean }).already_gone).toEqual(true);
    const record = JSON.parse(await readFile(path.join((got.structuredContent as { task_dir: string }).task_dir, 'task.json'), 'utf8')) as { deleted_at: string | null, status: string };
    expect(typeof record.deleted_at).toEqual('string');
    expect(record.status).toEqual('completed');
  });

  it('turns bridge and schema errors into isError results', async () => {
    const invalid = await client.callTool({ name: 'manus_delegate', arguments: { prompt: 'x', target: 'sandbox', working_directory: root, wait_seconds: 0 } });
    expect(invalid.isError).toEqual(true);
    expect((invalid.content as Array<{ text: string }>)[0].text).toInclude('Sandbox tasks cannot use');

    const schema = await client.callTool({ name: 'manus_wait', arguments: { task_ids: [], wait_seconds: 0 } });
    expect(schema.isError).toEqual(true);

    const local = await client.callTool({ name: 'manus_delegate', arguments: { prompt: 'x', target: 'local', wait_seconds: 0 } });
    expect(local.isError).toEqual(true);
    expect((local.content as Array<{ text: string }>)[0].text).toInclude('No device_id');
  });
});
