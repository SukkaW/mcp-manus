import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'mocha';
import { expect } from 'earl';
import type { ExecFile, ExecFileError } from '../credentials/exec';
import { packageRoot, skillDir } from '../guidance';
import { CODEX_TOOL_TIMEOUT_SEC, ensureCodexTimeout, install, serverCommand } from './install';
import type { InstallDeps } from './install';

const CODEX_TABLE = '[mcp_servers.manus]\ncommand = "node"\nargs = ["/abs/dist/bin.js", "mcp"]\n';

function failure(message: string, extra: Partial<ExecFileError> = {}): ExecFileError {
  return Object.assign(new Error(message), { code: 1, ...extra });
}

function deps(homedir: string, execFile: ExecFile, env: NodeJS.ProcessEnv = {}): InstallDeps {
  return {
    env,
    execFile,
    homedir,
    command: ['node', '/abs/dist/bin.js', 'mcp'],
    skillSource: skillDir(packageRoot())
  };
}

const missingClaudeFailingCodex: ExecFile = (file) => {
  if (file === 'claude') return Promise.reject(failure('spawn claude ENOENT', { code: 'ENOENT' }));
  return Promise.reject(failure('exit 2', { stderr: 'invalid config\n' }));
};

describe('commands/install', () => {
  let root: string;
  let runs = 0;
  const home = async () => {
    const dir = path.join(root, `home-${++runs}`);
    await mkdir(path.join(dir, '.codex'), { recursive: true });
    return dir;
  };

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'mcp-manus-install-'));
  });
  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('registers both hosts, adds the Codex timeout once and copies the skill', async () => {
    const homedir = await home();
    const configFile = path.join(homedir, '.codex', 'config.toml');
    const calls: string[][] = [];
    const execFile: ExecFile = async (file, args) => {
      calls.push([file, ...args]);
      if (file === 'codex' && args[1] === 'add') await writeFile(configFile, `# mine\n[mcp_servers.other]\ncommand = "x"\n\n${CODEX_TABLE}\n[mcp_servers.manus.env]\nMANUS_MCP_ROOT = "/custom root"\n`);
      return { stdout: 'ok\n', stderr: '' };
    };

    const steps = await install(deps(homedir, execFile, { MANUS_MCP_ROOT: '/custom root' }));
    expect(steps.map((step) => step.level)).toEqual(['ok', 'ok', 'ok']);
    expect(calls).toEqual([
      ['claude', 'mcp', 'add', '--scope', 'user', 'manus', '-e', 'MANUS_MCP_ROOT=/custom root', '--', 'node', '/abs/dist/bin.js', 'mcp'],
      ['codex', 'mcp', 'add', 'manus', '--env', 'MANUS_MCP_ROOT=/custom root', '--', 'node', '/abs/dist/bin.js', 'mcp']
    ]);
    expect(await readFile(configFile, 'utf8')).toEqual(`# mine\n[mcp_servers.other]\ncommand = "x"\n\n[mcp_servers.manus]\ntool_timeout_sec = ${CODEX_TOOL_TIMEOUT_SEC}\ncommand = "node"\nargs = ["/abs/dist/bin.js", "mcp"]\n\n[mcp_servers.manus.env]\nMANUS_MCP_ROOT = "/custom root"\n`);
    expect(await ensureCodexTimeout(configFile)).toEqual(CODEX_TOOL_TIMEOUT_SEC);

    const claudeSkill = await readFile(path.join(homedir, '.claude', 'skills', 'manus-delegate', 'SKILL.md'), 'utf8');
    const codexSkill = await readFile(path.join(homedir, '.agents', 'skills', 'manus-delegate', 'SKILL.md'), 'utf8');
    expect(claudeSkill).toEqual(await readFile(path.join(skillDir(packageRoot()), 'SKILL.md'), 'utf8'));
    expect(codexSkill).toEqual(claudeSkill);
  });

  it('re-adds an existing Claude Code entry, keeps a Codex timeout the user set with a warning when it is lower, and passes no env for the default root', async () => {
    const homedir = await home();
    const configFile = path.join(homedir, '.codex', 'config.toml');
    const calls: string[][] = [];
    let claudeAdds = 0;
    let timeout = '120 # mine';
    const execFile: ExecFile = async (file, args) => {
      calls.push([file, ...args]);
      if (file === 'claude' && args[1] === 'add' && claudeAdds++ === 0) throw failure('exit 1', { stderr: 'MCP server manus already exists in user config\n' });
      if (file === 'codex' && args[1] === 'add') await writeFile(configFile, `${CODEX_TABLE}tool_timeout_sec = ${timeout}\n`);
      return { stdout: '', stderr: '' };
    };

    const steps = await install(deps(homedir, execFile));
    expect(steps.map((step) => step.level)).toEqual(['ok', 'warn', 'ok']);
    expect(calls.slice(0, 3)).toEqual([
      ['claude', 'mcp', 'add', '--scope', 'user', 'manus', '--', 'node', '/abs/dist/bin.js', 'mcp'],
      ['claude', 'mcp', 'remove', '-s', 'user', 'manus'],
      ['claude', 'mcp', 'add', '--scope', 'user', 'manus', '--', 'node', '/abs/dist/bin.js', 'mcp']
    ]);
    expect(await readFile(configFile, 'utf8')).toEqual(`${CODEX_TABLE}tool_timeout_sec = 120 # mine\n`);
    expect(steps[1].detail).toInclude(`tool_timeout_sec = 120 is kept, but Codex may stop a Manus call that waits longer. Set it to ${CODEX_TOOL_TIMEOUT_SEC}.`);

    await writeFile(configFile, `${CODEX_TABLE}tool_timeout_sec = 1_200\n`);
    expect(await ensureCodexTimeout(configFile)).toEqual(1200);
    timeout = '"long"';
    const unreadable = await install(deps(homedir, execFile));
    expect(unreadable[1].level).toEqual('warn');
    expect(unreadable[1].detail).toInclude('could not be read');
  });

  it('skips a host whose CLI is missing and fails on other errors', async () => {
    const homedir = await home();
    const steps = await install(deps(homedir, missingClaudeFailingCodex));
    expect(steps.map((step) => step.level)).toEqual(['skip', 'fail', 'ok']);
    expect(steps[0].detail).toInclude('claude mcp add --scope user manus -- node /abs/dist/bin.js mcp');
    expect(steps[1].detail).toEqual('invalid config');
  });

  it('registers the global shim that runs this binary, whether a symlink or a pnpm script, else node with the real file', async () => {
    const dir = path.join(root, 'shims');
    await mkdir(path.join(dir, 'npm-bin'), { recursive: true });
    await mkdir(path.join(dir, 'pnpm-bin'));
    await mkdir(path.join(dir, 'other-bin'));
    const bin = path.join(dir, 'dist', 'bin.js');
    await mkdir(path.dirname(bin));
    await writeFile(bin, '');
    const real = await realpath(bin);
    await symlink(bin, path.join(dir, 'npm-bin', 'mcp-manus'));
    await writeFile(path.join(dir, 'pnpm-bin', 'mcp-manus'), `#!/bin/sh\nexec node "$basedir/../dist/./bin.js" "$@"\n# cmd-shim-target=${path.join(dir, 'dist', '.', 'bin.js')}\n`);
    await writeFile(path.join(dir, 'other-bin', 'mcp-manus'), '#!/bin/sh\nexec node /elsewhere/bin.js "$@"\n');

    expect(await serverCommand(real, { PATH: [path.join(dir, 'other-bin'), path.join(dir, 'npm-bin')].join(path.delimiter) })).toEqual([path.join(dir, 'npm-bin', 'mcp-manus'), 'mcp']);
    expect(await serverCommand(real, { PATH: [path.join(dir, 'missing'), '', path.join(dir, 'pnpm-bin')].join(path.delimiter) })).toEqual([path.join(dir, 'pnpm-bin', 'mcp-manus'), 'mcp']);
    expect(await serverCommand(real, { PATH: path.join(dir, 'other-bin') })).toEqual(['node', real, 'mcp']);
    expect(await serverCommand(real, {})).toEqual(['node', real, 'mcp']);
  });

  it('reports a Codex config without the server table', async () => {
    const configFile = path.join(await home(), '.codex', 'config.toml');
    await writeFile(configFile, '[mcp_servers.other]\ncommand = "x"\n');
    expect(await ensureCodexTimeout(configFile)).toEqual('table-missing');
  });
});
