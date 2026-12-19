import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig, stateDirectory } from '../src/config.ts';
import { defaultConfigPath, GATEWAY, harnessPaths, normalize, setup } from '../src/setup.ts';
import {
  entriesFor,
  type Harness,
  object,
  parseDocument,
  serialize,
} from '../src/setup-adapters.ts';
import { temporary } from './helpers.ts';

function locations(harness: Harness) {
  const root = temporary();
  return {
    harness,
    home: join(root, 'user home'),
    project: join(root, 'workspace space'),
    state: join(root, 'app state'),
    env: {},
  };
}
function write(path: string, value: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}
function fixture(harness: Harness, servers: Record<string, unknown>) {
  const config = { unrelated: 'retained' };
  Object.assign(entriesFor(harness, config), servers);
  return serialize(harness, config);
}
function read(harness: Harness, path: string) {
  return parseDocument(harness, readFileSync(path));
}

const agents = [
  'claude',
  'grok',
  'copilot',
  'vscode',
  'hermes',
  'openclaw',
  'cursor',
  'gemini',
] as const;
it.each(agents)(
  'migrates %s, preserves settings, is repeatable and restores exact bytes',
  (harness) => {
    const options = locations(harness);
    const [user, project] = harnessPaths(harness, options.project, options.home, options.env);
    const reference = harness === 'vscode' || harness === 'cursor' ? `\${env:TOKEN}` : `\${TOKEN}`;
    const original = fixture(harness, {
      local: { command: 'node', args: ['with space.js'], env: { KEY: reference } },
      remote:
        harness === 'gemini'
          ? {
              httpUrl: 'https://example.test/mcp',
              headers: { Authorization: `Bearer ${reference}` },
            }
          : { url: 'https://example.test/mcp', headers: { Authorization: `Bearer ${reference}` } },
    });
    write(user, original);
    const local = fixture(harness, { local: { command: 'other', cwd: 'nested' } });
    if (project !== user) write(project, local);
    const preview = setup({ ...options, dryRun: true });
    expect(preview.action).toBe('preview');
    expect(preview.servers).toEqual(['local', 'remote']);
    expect(existsSync(options.state)).toBe(false);
    expect(readFileSync(user, 'utf8')).toBe(original);
    const result = setup(options);
    expect(result.action).toBe('migrated');
    const userProfile = result.profiles?.[0] as string;
    const userConfig = loadConfig(userProfile);
    expect(userConfig.servers.local).toMatchObject({
      command: 'node',
      args: ['with space.js'],
      env: { KEY: `\${TOKEN}` },
      enabled: true,
    });
    expect(userConfig.servers.remote).toMatchObject({
      transport: 'http',
      url: 'https://example.test/mcp',
      headers: { Authorization: `Bearer \${TOKEN}` },
    });
    const native = read(harness, user);
    expect(native.unrelated).toBe('retained');
    const registered = entriesFor(harness, native);
    expect(registered[GATEWAY]).toMatchObject({
      command: process.execPath,
      args: [expect.any(String), 'serv', '--config', userProfile, '--profile', `${harness}-user`],
      env: { TOKEN: reference, MCP_TO_CODEMODE_HOME: options.state },
    });
    if (['grok', 'copilot', 'hermes', 'openclaw'].includes(harness))
      expect(registered.local).toMatchObject({ enabled: false });
    else expect(registered.local).toBeUndefined();
    if (project !== user) {
      const projectProfile = result.profiles?.[1] as string;
      expect(loadConfig(projectProfile).servers.local).toMatchObject({
        command: 'other',
        cwd: resolve(options.project, 'nested'),
      });
      expect(loadConfig(projectProfile).servers.remote).toEqual(userConfig.servers.remote);
      expect(defaultConfigPath(options.state, join(options.project, 'child'))).toBe(projectProfile);
    } else {
      expect(result.profiles).toEqual([userProfile]);
      expect(() => setup({ ...options, scope: 'project' })).toThrow('user scope only');
    }
    expect(setup(options).action).toBe('already configured');
    expect(setup({ ...options, undo: true, dryRun: true }).action).toBe('preview undo');
    expect(setup({ ...options, undo: true }).action).toBe('undone');
    expect(readFileSync(user, 'utf8')).toBe(original);
    if (project !== user) expect(readFileSync(project, 'utf8')).toBe(local);
    expect(existsSync(userProfile)).toBe(false);
  },
);

it.each(agents)(
  'rejects unsupported settings and conflicting registrations for %s before writing',
  (harness) => {
    const options = locations(harness);
    const [user] = harnessPaths(harness, options.project, options.home, options.env);
    const bad = fixture(harness, { unsupported: { command: 'node', oauth: {} } });
    write(user, bad);
    expect(() => setup(options)).toThrow('Cannot migrate server unsupported');
    expect(readFileSync(user, 'utf8')).toBe(bad);
    expect(existsSync(join(options.state, 'profiles'))).toBe(false);
    const conflict = fixture(harness, { [GATEWAY]: { command: 'different' } });
    write(user, conflict);
    expect(() => setup(options)).toThrow('Gateway name already in use');
    expect(readFileSync(user, 'utf8')).toBe(conflict);
    write(user, 'invalid: {{{');
    expect(() => setup(options)).toThrow();
  },
);

it.each(['grok', 'copilot', 'hermes', 'openclaw'] as const)(
  'preserves disabled %s configurations',
  (harness) => {
    const options = locations(harness);
    const [user, project] = harnessPaths(harness, options.project, options.home, options.env);
    write(
      user,
      fixture(harness, {
        inactive: { command: 'node', enabled: false },
        active: { command: 'node' },
      }),
    );
    if (user !== project) write(project, fixture(harness, { active: { enabled: false } }));
    const result = setup(options);
    expect(result.servers).toEqual(['active']);
    expect(loadConfig(result.profiles?.[0] as string).servers.inactive).toMatchObject({
      command: 'node',
      enabled: false,
    });
    if (user !== project)
      expect(loadConfig(result.profiles?.[1] as string).servers.active.enabled).toBe(false);
    expect(setup(options).action).toBe('already configured');
  },
);

it('imports native Claude local configurations and combines local overrides with shared project sources', () => {
  for (const shared of [false, true]) {
    const options = locations('claude');
    const [user, project] = harnessPaths('claude', options.project, options.home, options.env);
    const original = JSON.stringify(
      {
        mcpServers: { alpha: { command: 'node' } },
        projects: {
          [options.project]: { other: true, mcpServers: { beta: { command: 'local' } } },
          unrelated: { mcpServers: { kept: { command: 'node' } } },
        },
      },
      null,
      2,
    );
    write(user, original);
    const workspace = fixture('claude', {
      beta: { command: 'shared' },
      gamma: { command: 'node' },
    });
    if (shared) write(project, workspace);
    const result = setup(options);
    const profile = result.profiles?.[1] as string;
    expect(loadConfig(profile).servers.beta.command).toBe('local');
    expect(loadConfig(profile).servers.alpha.command).toBe('node');
    if (shared) expect(loadConfig(profile).servers.gamma.command).toBe('node');
    const data = read('claude', user);
    const projects = object(data.projects);
    expect(object(projects.unrelated).mcpServers).toEqual({ kept: { command: 'node' } });
    expect(object(projects[options.project]).other).toBe(true);
    expect(setup(options).action).toBe('already configured');
    setup({ ...options, undo: true });
    expect(readFileSync(user, 'utf8')).toBe(original);
    if (shared) expect(readFileSync(project, 'utf8')).toBe(workspace);
  }
});

it('uses both Copilot workspace files, with the root file taking precedence', () => {
  const options = locations('copilot');
  const [user, project] = harnessPaths('copilot', options.project, options.home, options.env);
  const alternate = join(options.project, '.github', 'mcp.json');
  const raw = '{ // jsonc\n "same": { "command": "low" }, "other": { "command": "node" }, }';
  write(alternate, raw);
  expect(harnessPaths('copilot', options.project, options.home, options.env)[1]).toBe(alternate);
  write(project, fixture('copilot', { same: { command: 'high' } }));
  write(user, fixture('copilot', { global: { command: 'node' } }));
  const report = setup(options);
  expect(loadConfig(report.profiles?.[1] as string).servers.same.command).toBe('high');
  expect(loadConfig(report.profiles?.[1] as string).servers.other.command).toBe('node');
  expect(entriesFor('copilot', read('copilot', alternate))).toEqual({});
  expect(setup(options).action).toBe('already configured');
  setup({ ...options, undo: true });
  expect(readFileSync(alternate, 'utf8')).toBe(raw);
});

it('normalizes native timeout, authentication and filter fields', () => {
  expect(
    normalize('grok', {
      url: 'https://example.test/sse',
      bearer_token_env_var: 'TOKEN',
      startup_timeout_sec: 2,
      tool_timeout_sec: 3,
    }),
  ).toMatchObject({
    transport: 'sse',
    bearerTokenEnvVar: 'TOKEN',
    startupTimeoutMs: 2000,
    toolTimeoutMs: 3000,
  });
  expect(
    normalize('copilot', {
      type: 'local',
      command: 'npm.cmd',
      env: { TOKEN: '$TOKEN' },
      tools: ['read'],
      timeout: 123,
    }),
  ).toMatchObject({
    transport: 'stdio',
    env: { TOKEN: `\${TOKEN}` },
    enabledTools: ['read'],
    startupTimeoutMs: 123,
    toolTimeoutMs: 123,
  });
  expect(normalize('copilot', { command: 'node', tools: ['*'] }).enabledTools).toBeUndefined();
  expect(
    normalize('hermes', {
      command: 'node',
      timeout: 2,
      connect_timeout: 3,
      tools: { include: ['one'], exclude: ['two'] },
      supports_parallel_tool_calls: true,
    }),
  ).toMatchObject({
    startupTimeoutMs: 3000,
    toolTimeoutMs: 2000,
    enabledTools: ['one'],
    disabledTools: [],
    parallel: true,
  });
  expect(
    normalize('openclaw', {
      url: 'https://example.test',
      transport: 'streamable-http',
      connectionTimeoutMs: 12,
      requestTimeoutMs: 34,
      toolFilter: { include: ['read'], exclude: ['delete'] },
    }),
  ).toMatchObject({
    transport: 'http',
    startupTimeoutMs: 12,
    toolTimeoutMs: 34,
    enabledTools: ['read'],
    disabledTools: ['delete'],
  });
  expect(
    normalize('gemini', {
      url: 'https://example.test/events',
      timeout: 42,
      includeTools: [],
      excludeTools: ['delete'],
      trust: false,
    }),
  ).toMatchObject({
    transport: 'sse',
    startupTimeoutMs: 42,
    toolTimeoutMs: 42,
    enabledTools: [],
    disabledTools: ['delete'],
  });
  expect(
    normalize('cursor', { command: 'node', args: [`\${env.TOKEN}`], cwd: `\${env:ROOT}` }),
  ).toMatchObject({ args: [`\${TOKEN}`], cwd: `\${ROOT}` });
  for (const [agent, raw] of [
    ['vscode', { command: `\${input:command}` }],
    ['grok', { url: 'https://example.test', headers: { A: '{{session_id}}' } }],
    ['claude', { command: `\${VAR:-default}` }],
    ['hermes', { command: 'node', tools: { resources: true } }],
    ['hermes', { command: 'node', tools: { include: 123 } }],
    ['openclaw', { command: 'node', toolFilter: { include: ['read_?'] } }],
    ['hermes', { command: 'node', timeout: '10' }],
    ['copilot', { command: 'node', tools: 'read' }],
    ['gemini', { url: 'https://example.test', httpUrl: 'https://example.test' }],
  ] as const)
    expect(() => normalize(agent, raw)).toThrow();
});

it('detects native policy settings before changing user or project configurations', () => {
  const claude = locations('claude');
  const [user] = harnessPaths('claude', claude.project, claude.home, claude.env);
  const bytes = fixture('claude', { server: { command: 'node' } });
  write(user, bytes);
  const settings = join(claude.project, '.claude', 'settings.local.json');
  write(settings, JSON.stringify({ permissions: { deny: ['mcp__server__delete'] } }));
  expect(() => setup(claude)).toThrow('Unsupported Claude MCP permissions');
  write(settings, JSON.stringify({ disabledMcpjsonServers: ['server'] }));
  expect(() => setup(claude)).toThrow('Unsupported Claude MCP restrictions');
  expect(readFileSync(user, 'utf8')).toBe(bytes);
  const vscode = locations('vscode');
  const [vsUser, vsProject] = harnessPaths('vscode', vscode.project, vscode.home, vscode.env);
  write(vsUser, fixture('vscode', { server: { command: 'node' } }));
  write(vsProject, '{"inputs":[{"id":"token"}],"servers":{}}');
  expect(() => setup(vscode)).toThrow('Unsupported VS Code MCP inputs');
  write(vsProject, '{"sandbox":{},"servers":{}}');
  expect(() => setup(vscode)).toThrow('Unsupported VS Code MCP sandbox');
  const gemini = locations('gemini');
  const [geminiUser] = harnessPaths('gemini', gemini.project, gemini.home, gemini.env);
  write(geminiUser, '{"mcp":{"allowed":["test"]},"mcpServers":{}}');
  expect(() => setup(gemini)).toThrow('Unsupported Gemini MCP restrictions');
});

it('selects Windows state and native application paths, including legacy state', () => {
  const root = temporary();
  const local = join(root, 'Local AppData');
  expect(stateDirectory({ LOCALAPPDATA: local }, root, 'win32')).toBe(
    join(local, 'mcp-to-codemode'),
  );
  expect(stateDirectory({}, root, 'win32')).toBe(join(root, 'AppData', 'Local', 'mcp-to-codemode'));
  const legacy = join(root, '.config', 'mcp-to-codemode');
  mkdirSync(legacy, { recursive: true });
  expect(stateDirectory({ LOCALAPPDATA: local }, root, 'win32')).toBe(legacy);
  mkdirSync(join(local, 'mcp-to-codemode'), { recursive: true });
  expect(stateDirectory({ LOCALAPPDATA: local }, root, 'win32')).toBe(
    join(local, 'mcp-to-codemode'),
  );
  expect(stateDirectory({ MCP_TO_CODEMODE_HOME: root }, root, 'win32')).toBe(root);
  const project = join(root, 'project');
  expect(harnessPaths('vscode', project, root, { APPDATA: root }, 'win32')[0]).toBe(
    join(root, 'Code', 'User', 'mcp.json'),
  );
  expect(harnessPaths('vscode', project, root, {}, 'win32')[0]).toBe(
    join(root, 'AppData', 'Roaming', 'Code', 'User', 'mcp.json'),
  );
  expect(harnessPaths('vscode', project, root, {}, 'darwin')[0]).toBe(
    join(root, 'Library', 'Application Support', 'Code', 'User', 'mcp.json'),
  );
  expect(harnessPaths('vscode', project, root, { XDG_CONFIG_HOME: local }, 'linux')[0]).toBe(
    join(local, 'Code', 'User', 'mcp.json'),
  );
  expect(harnessPaths('vscode', project, root, {}, 'linux')[0]).toBe(
    join(root, '.config', 'Code', 'User', 'mcp.json'),
  );
  expect(harnessPaths('grok', project, root, { GROK_HOME: local })[0]).toBe(
    join(local, 'config.toml'),
  );
  expect(harnessPaths('hermes', project, root, { HERMES_HOME: local })[0]).toBe(
    join(local, 'config.yaml'),
  );
  expect(harnessPaths('copilot', project, root, { COPILOT_HOME: local })[0]).toBe(
    join(local, 'mcp-config.json'),
  );
  expect(harnessPaths('claude', project, root, { CLAUDE_CONFIG_DIR: local })[0]).toBe(
    join(local, '.claude.json'),
  );
  expect(harnessPaths('openclaw', project, root, { OPENCLAW_CONFIG_PATH: local })[0]).toBe(local);
  expect(harnessPaths('openclaw', project, root, { OPENCLAW_STATE_DIR: local })[0]).toBe(
    join(local, 'openclaw.json'),
  );
  expect(harnessPaths('openclaw', project, root, { OPENCLAW_HOME: local })[0]).toBe(
    join(local, '.openclaw', 'openclaw.json'),
  );
  expect(harnessPaths('gemini', project, root, { GEMINI_CLI_HOME: local })[0]).toBe(
    join(local, '.gemini', 'settings.json'),
  );
});

it('parses JSON5, JSONC, YAML and BOM inputs, preserving values on serialization', () => {
  expect(
    entriesFor(
      'openclaw',
      parseDocument('openclaw', Buffer.from("{mcp: {servers: {test: {command: 'node',},},},}")),
    ),
  ).toEqual({ test: { command: 'node' } });
  expect(
    entriesFor(
      'vscode',
      parseDocument(
        'vscode',
        Buffer.from('\uFEFF{ // comment\n "servers": {"test": {"command":"node"},},}'),
      ),
    ),
  ).toEqual({ test: { command: 'node' } });
  expect(
    entriesFor(
      'hermes',
      parseDocument('hermes', Buffer.from('# comment\nmcp_servers:\n  test:\n    command: node\n')),
    ),
  ).toEqual({ test: { command: 'node' } });
  expect(parseDocument('hermes', Buffer.from('# empty'))).toEqual({});
  expect(() => parseDocument('claude', Buffer.from('null'))).toThrow(
    'Expected configuration object',
  );
});

it('preserves wildcard OpenClaw tool filters and rejects unsupported patterns', () => {
  expect(
    normalize('openclaw', {
      command: 'node',
      toolFilter: { include: ['read_*'], exclude: ['read_admin*'] },
    }),
  ).toMatchObject({
    globToolFilters: true,
    enabledTools: ['read_*'],
    disabledTools: ['read_admin*'],
  });
  expect(
    normalize('hermes', {
      command: 'node',
      tools: { include: 'read_*', exclude: ['read_admin'], resources: false, prompts: false },
    }),
  ).toMatchObject({ enabledTools: ['read_*'], disabledTools: [], globToolFilters: true });
  expect(() =>
    normalize('openclaw', { command: 'node', toolFilter: { exclude: ['server__delete'] } }),
  ).toThrow('Unsupported tool filter pattern');
  expect(() => normalize('copilot', { command: 'node', tools: ['*', 12] })).toThrow(
    'Invalid tools list',
  );
  expect(normalize('gemini', { httpUrl: 'https://example.test/sse' }).transport).toBe('http');
});

it('rejects explicit unsupported policies and configuration includes before writing', () => {
  const grok = locations('grok');
  const [grokPath] = harnessPaths('grok', grok.project, grok.home, grok.env);
  write(grokPath, '[permission]\ndeny=["MCPTool(server__delete)"]\n');
  expect(() => setup(grok)).toThrow('Unsupported Grok MCP permissions');
  write(grokPath, '[[permission.rules]]\naction="deny"\ntool="mcp"\n');
  expect(() => setup(grok)).toThrow('Unsupported Grok MCP permissions');
  const claw = locations('openclaw');
  const [clawPath] = harnessPaths('openclaw', claw.project, claw.home, claw.env);
  write(clawPath, '{tools:{deny:["server__delete"]},mcp:{servers:{server:{command:"node"}}}}');
  expect(() => setup(claw)).toThrow('Unsupported OpenClaw MCP tool policies');
  write(clawPath, '{mcp:{$include:"mcp.json"}}');
  expect(() => setup(claw)).toThrow('Unsupported OpenClaw configuration include');
  write(clawPath, '{$include:"mcp.json"}');
  expect(() => setup(claw)).toThrow('Unsupported OpenClaw configuration include');
  const gemini = locations('gemini');
  const [geminiPath] = harnessPaths('gemini', gemini.project, gemini.home, gemini.env);
  write(geminiPath, '{"tools":{"exclude":["mcp_server_delete"]}}');
  expect(() => setup(gemini)).toThrow('Unsupported Gemini MCP tool policies');
  write(geminiPath, '{}');
  const policy = join(dirname(geminiPath), 'policies', 'rule.toml');
  write(policy, '[[rule]]\nmcpName="server"\ndecision="deny"\n');
  expect(() => setup(gemini)).toThrow('Unsupported Gemini MCP tool policies');
  write(policy, '[[rule]]\ntoolName="read_file"\ndecision="deny"\n');
  expect(setup(gemini).action).toBe('migrated');
  expect(() =>
    normalize('codex', { command: 'node', tools: { delete: { approval_mode: 'deny' } } }),
  ).toThrow('Unsupported per-tool settings');
  expect(() =>
    normalize('codex', { command: 'node', default_tools_approval_mode: 'deny' }),
  ).toThrow('Unsupported tool approval mode');
  expect(() =>
    entriesFor('cursor', JSON.parse('{"mcpServers":{"__proto__":{"command":"node"}}}')),
  ).toThrow('Unsupported server name');
});

it.each(agents)('supports independent scope setup and undo for %s', (harness) => {
  const options = locations(harness);
  const [user, project] = harnessPaths(harness, options.project, options.home, options.env);
  const original = fixture(harness, { shared: { command: 'node' } });
  write(user, original);
  if (user !== project) {
    const local = fixture(harness, { shared: { command: 'other' } });
    write(project, local);
    expect(() => setup({ ...options, scope: 'project', dryRun: true })).toThrow(
      'Migrate user configuration first',
    );
    const global = setup({ ...options, scope: 'user' });
    const profile = setup({ ...options, scope: 'project' }).profiles?.[0] as string;
    expect(loadConfig(profile).parent).toBe(global.profiles?.[0]);
    expect(loadConfig(profile).servers.shared.command).toBe('other');
    expect(() => setup({ ...options, scope: 'user', undo: true })).toThrow(
      'Undo dependent project migrations first',
    );
    expect(setup({ ...options, scope: 'project', undo: true }).action).toBe('undone');
    expect(readFileSync(project, 'utf8')).toBe(local);
  } else {
    expect(setup({ ...options, scope: 'user' }).action).toBe('migrated');
  }
  expect(setup({ ...options, scope: 'user', undo: true }).action).toBe('undone');
  expect(readFileSync(user, 'utf8')).toBe(original);
});
