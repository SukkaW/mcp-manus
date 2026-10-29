import { describe, it } from 'mocha';
import { expect } from 'earl';
import { localIsoString, newShortId, normalizeClientName, slugifyTitle, taskDirName } from './layout';

const UTC_OFFSET_SUFFIX = /[+-]\d{2}:\d{2}$/;
const SHORT_ID = /^[a-z0-9]{6}$/;

describe('records/layout', () => {
  it('normalizes MCP client names', () => {
    expect(normalizeClientName('claude-code')).toEqual('claude');
    expect(normalizeClientName('Codex CLI')).toEqual('codex');
    expect(normalizeClientName('mcp-manus')).toEqual('cli');
    expect(normalizeClientName('inspector')).toEqual('other');
    expect(normalizeClientName(undefined)).toEqual('other');
  });

  it('keeps letters and digits of any script in the slug, at most 32 characters', () => {
    expect(slugifyTitle('竞品调研: Q4 (draft)')).toEqual('竞品调研-Q4-draft');
    expect(slugifyTitle('   ')).toEqual('task');
    expect(slugifyTitle('a'.repeat(50)).length).toEqual(32);
    expect(slugifyTitle('x'.repeat(31) + '-y')).toEqual('x'.repeat(31));
  });

  it('builds the task directory name from local time', () => {
    const date = new Date(2026, 9, 29, 2, 15, 7);
    expect(taskDirName(date, 'claude', '竞品调研', 'k3f9q2')).toEqual('2026-10-29_0215_claude_竞品调研_k3f9q2');
    expect(localIsoString(date).startsWith('2026-10-29T02:15:07')).toEqual(true);
    expect(UTC_OFFSET_SUFFIX.test(localIsoString(date))).toEqual(true);
  });

  it('generates six-character lowercase alphanumeric ids', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 50; i++) ids.add(newShortId());
    expect(ids.size).toBeGreaterThan(45);
    for (const id of ids) expect(SHORT_ID.test(id)).toEqual(true);
  });
});
