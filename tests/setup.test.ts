import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { expect, it } from 'vitest';
import { loadConfig } from '../src/config.ts';
import {
  type Change,
  defaultConfigPath,
  GATEWAY,
  harnessPaths,
  normalize,
  persist,
  recover,
  setup,
} from '../src/setup.ts';
import { temporary } from './helpers.ts';

function locations() {
  const root = temporary();
  return {
    home: join(root, 'home'),
    project: join(root, 'project'),
    state: join(root, 'state'),
    env: {},
  };
}
function write(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}
function encode(data: string) {
  return Buffer.from(data).toString('base64');
}
it('migrates Codex global/project scopes, preserves overrides and restores originals', () => {
  const options = { harness: 'codex' as const, ...locations() };
  const [user, local] = harnessPaths('codex', options.project, options.home, options.env);
  const original = `model="fixture"\n# original comment\n[mcp_servers.alpha]\ncommand="node"\nargs=["server.js"]\nenabled_tools=["one"]\ndisabled_tools=["two"]\nenv_vars=["TOKEN"]\n[mcp_servers.disabled]\nenabled=false\nurl="https://example.test/mcp"\n`;
  const workspace =
    '[mcp_servers.alpha]\nenabled=false\n[mcp_servers.beta]\nurl="https://example.test/mcp"\n';
  write(user, original);
  write(local, workspace);
  expect(setup({ ...options, dryRun: true })).toMatchObject({
    action: 'preview',
    servers: ['alpha', 'beta'],
  });
  expect(existsSync(options.state)).toBe(false);
  expect(readFileSync(user, 'utf8')).toBe(original);
  expect(setup(options)).toMatchObject({ action: 'migrated', servers: ['alpha', 'beta'] });
  const parsed = parseToml(readFileSync(user, 'utf8')) as unknown as {
    model: string;
    mcp_servers: Record<string, { enabled: boolean; args: string[] }>;
  };
  expect(parsed.model).toBe('fixture');
  expect(parsed.mcp_servers.alpha.enabled).toBe(false);
  expect(parsed.mcp_servers.disabled.enabled).toBe(false);
  const profile = parsed.mcp_servers[GATEWAY].args[3];
  if (process.platform !== 'win32') expect(statSync(profile).mode & 0o777).toBe(0o600);
  expect(loadConfig(profile).servers.alpha).toMatchObject({
    enabled: true,
    enabledTools: ['one'],
    disabledTools: ['two'],
    envVars: ['TOKEN'],
  });
  expect(loadConfig(profile).servers.disabled).toBeUndefined();
  const localParsed = parseToml(readFileSync(local, 'utf8')) as unknown as {
    mcp_servers: Record<string, { args: string[] }>;
  };
  const localProfile = localParsed.mcp_servers[GATEWAY].args[3];
  expect(loadConfig(localProfile).servers.alpha.enabled).toBe(false);
  expect(loadConfig(localProfile).servers.beta.url).toBe('https://example.test/mcp');
  expect(setup(options).action).toBe('already configured');
  expect(setup({ ...options, undo: true, dryRun: true }).action).toBe('preview undo');
  expect(setup({ ...options, undo: true }).action).toBe('undone');
  expect(readFileSync(user, 'utf8')).toBe(original);
  expect(readFileSync(local, 'utf8')).toBe(workspace);
  expect(existsSync(profile)).toBe(false);
  expect(setup({ ...options, undo: true }).action).toBe('nothing to undo');
});
it('migrates Kiro with restrictions and detects configuration drift', () => {
  const options = { harness: 'kiro' as const, ...locations(), scope: 'user' as const };
  const [user] = harnessPaths('kiro', options.project, options.home, options.env);
  const original = {
    other: true,
    mcpServers: {
      remote: {
        url: 'https://example.com/sse',
        headers: { auth: `\${TOKEN}` },
        disabledTools: ['delete'],
        autoApprove: ['*'],
      },
    },
  };
  write(user, JSON.stringify(original));
  setup(options);
  const parsed = JSON.parse(readFileSync(user, 'utf8'));
  expect(parsed.other).toBe(true);
  expect(parsed.mcpServers.remote.disabled).toBe(true);
  expect(parsed.mcpServers[GATEWAY].autoApprove).toEqual([]);
  const config = loadConfig(parsed.mcpServers[GATEWAY].args[3]);
  expect(config.servers.remote).toMatchObject({
    transport: 'sse',
    expandEnv: true,
    disabledTools: ['delete'],
    headers: { auth: `\${TOKEN}` },
    startupTimeoutMs: 60000,
  });
  write(user, `${readFileSync(user, 'utf8')}\n`);
  expect(() => setup({ ...options, undo: true })).toThrow('changed since migration');
});
it('rejects unsupported settings, conflicts and unconverted user connections before migrating', () => {
  const options = { harness: 'codex' as const, ...locations() };
  const [user, local] = harnessPaths('codex', options.project, options.home, options.env);
  const original = '[mcp_servers.good]\ncommand="node"\n';
  write(user, original);
  write(local, '[mcp_servers.bad]\nurl="https://example.com"\noauth_resource="secret"\n');
  expect(() => setup(options)).toThrow('Cannot migrate server bad');
  expect(readFileSync(user, 'utf8')).toBe(original);
  expect(existsSync(join(options.state, 'profiles'))).toBe(false);
  expect(() => setup({ ...options, scope: 'project' })).toThrow('Migrate user configuration first');
  write(user, `[mcp_servers.${GATEWAY}]\ncommand="other"\n`);
  expect(() => setup({ ...options, scope: 'user' })).toThrow('Gateway name already in use');
});
it('recovers interrupted transactions and rolls back prior writes on conflicts', () => {
  const root = temporary(),
    backups = join(root, 'backups'),
    directory = join(backups, 'txn'),
    one = join(root, 'one'),
    two = join(root, 'two');
  write(one, 'old');
  write(two, 'different');
  const changes: Change[] = [
    { path: one, before: encode('old'), after: encode('new'), beforeMode: 0o600, afterMode: 0o600 },
    { path: two, before: encode('old'), after: encode('new'), beforeMode: 0o600, afterMode: 0o600 },
  ];
  expect(() => persist(directory, changes)).toThrow('during migration');
  expect(readFileSync(one, 'utf8')).toBe('old');
  expect(readFileSync(two, 'utf8')).toBe('different');
  write(two, 'old');
  persist(directory, changes);
  expect(readFileSync(one, 'utf8')).toBe('new');
  const completed = readdirSync(directory).find(
    (name) => JSON.parse(readFileSync(join(directory, name), 'utf8')).status === 'complete',
  );
  if (!completed) throw new Error('Missing completed transaction');
  const journal = join(directory, completed);
  const value = JSON.parse(readFileSync(journal, 'utf8'));
  value.status = 'pending';
  write(journal, JSON.stringify(value));
  recover(backups);
  expect(readFileSync(one, 'utf8')).toBe('old');
  expect(readFileSync(two, 'utf8')).toBe('old');
  expect(JSON.parse(readFileSync(journal, 'utf8')).status).toBe('rolled_back');
});
it('normalizes supported connection settings and rejects unsupported options', () => {
  const config = normalize(
    'codex',
    {
      command: 'node',
      cwd: 'sub',
      args: ['x'],
      env_vars: [{ name: 'TOKEN', source: 'local' }],
      startup_timeout_sec: 2,
      tool_timeout_sec: 3,
      required: true,
      supports_parallel_tool_calls: true,
      tools: { a: { approval_mode: 'prompt' } },
    },
    '/project',
  );
  expect(config).toMatchObject({
    cwd: resolve('/project', 'sub'),
    startupTimeoutMs: 2000,
    toolTimeoutMs: 3000,
    envVars: ['TOKEN'],
    parallel: true,
    required: true,
  });
  expect(
    normalize('kiro', {
      url: 'https://example.com/mcp',
      type: 'streamable-http',
      timeout: 123,
      requestTimeout: 456,
    }),
  ).toMatchObject({ transport: 'http', startupTimeoutMs: 123, toolTimeoutMs: 456 });
  for (const raw of [
    { command: 'x', environment_id: 'cloud' },
    { command: 'x', omit_tools_from: ['code_mode'] },
    { command: 'x', tools: { a: { output_token_limit: 123 } } },
    { command: 'x', startup_readiness: 'catalog' },
    { command: 'x', tool_input_schema_max_bytes: 10 },
    { command: 'x', env_vars: [{ name: 'x', source: 'remote' }] },
    { command: 'x', oauth: {} },
  ])
    expect(() => normalize('codex', raw)).toThrow();
  expect(harnessPaths('codex', '/workspace', '/home', { CODEX_HOME: '/custom' })).toEqual([
    join('/custom', 'config.toml'),
    join('/workspace', '.codex', 'config.toml'),
  ]);
});
it('supports explicit project setup and refuses to undo a required parent profile', () => {
  const options = { harness: 'codex' as const, ...locations() };
  const [user, local] = harnessPaths('codex', options.project, options.home, options.env);
  write(user, '[mcp_servers.global]\ncommand="node"\n');
  write(local, '[mcp_servers.local]\ncommand="node"\n');
  setup({ ...options, scope: 'user' });
  setup({ ...options, scope: 'project' });
  expect(() => setup({ ...options, scope: 'user', undo: true })).toThrow(
    'Undo dependent project migrations first',
  );
  expect(setup({ ...options, scope: 'project', undo: true }).action).toBe('undone');
  expect(setup({ ...options, scope: 'user', undo: true }).action).toBe('undone');
  write(join(options.state, 'setup.lock'), String(process.pid));
  expect(() => setup(options)).toThrow('Setup is locked by another process');
  write(join(options.state, 'setup.lock'), 'garbage');
  expect(() => setup(options)).toThrow('Setup is locked');
});
it('imports all supported Codex and Kiro connection settings', () => {
  const codex = normalize('codex', {
    url: 'https://example.com/mcp',
    http_headers: { 'X-Header': 'static' },
    env_http_headers: { 'X-Env': 'TOKEN' },
    bearer_token_env_var: 'AUTH',
    env: { X: 'value' },
    env_vars: ['Y'],
    enabled: true,
    enabled_tools: [],
    disabled_tools: ['blocked'],
    startup_timeout_ms: 1234,
    tool_timeout_sec: 2,
    supports_parallel_tool_calls: true,
    required: true,
    default_tools_approval_mode: 'prompt',
    tools: { one: { approval_mode: 'prompt' }, two: { approval_mode: 'auto' } },
    startup_readiness: 'connection',
    environment_id: 'local',
    omit_tools_from: [],
  });
  expect(codex).toEqual({
    transport: 'http',
    args: [],
    url: 'https://example.com/mcp',
    env: { X: 'value' },
    envVars: ['Y'],
    headers: { 'X-Header': 'static' },
    envHeaders: { 'X-Env': 'TOKEN' },
    bearerTokenEnvVar: 'AUTH',
    expandEnv: false,
    enabled: true,
    enabledTools: [],
    disabledTools: ['blocked'],
    startupTimeoutMs: 1234,
    toolTimeoutMs: 2000,
    parallel: true,
    required: true,
  });
  const kiro = normalize(
    'kiro',
    {
      command: 'node',
      args: ['server.js'],
      cwd: 'nested',
      env: { KEY: 'value' },
      type: 'stdio',
      disabled: false,
      autoApprove: ['read'],
      disabledTools: ['delete'],
      timeout: 2000,
      requestTimeout: 3000,
    },
    '/project',
  );
  expect(kiro).toMatchObject({
    command: 'node',
    args: ['server.js'],
    cwd: resolve('/project', 'nested'),
    env: { KEY: 'value' },
    transport: 'stdio',
    disabledTools: ['delete'],
    startupTimeoutMs: 2000,
    toolTimeoutMs: 3000,
  });
  expect(normalize('codex', { url: 'https://example.com/v1/sse/' }).transport).toBe('sse');
  expect(normalize('codex', { url: 'https://example.com/sse-other' }).transport).toBe('http');
  for (const entry of [
    { command: 'node', unsupported: true },
    { command: 'node', environment_id: 'cloud' },
    {
      command: 'node',
      tools: {
        one: { approval_mode: 'auto', output_token_limit: 123 },
        two: { approval_mode: 'prompt' },
      },
    },
  ])
    expect(() => normalize('codex', entry)).toThrow();
});
it('merges Codex project tables and retains disabled inherited servers', () => {
  const options = { harness: 'codex' as const, ...locations() };
  const [user, local] = harnessPaths('codex', options.project, options.home, options.env);
  write(
    user,
    '[mcp_servers.active]\ncommand="node"\n[mcp_servers.active.env]\nA="a"\n[mcp_servers.inactive]\ncommand="node"\nenabled=false\n',
  );
  write(local, '[mcp_servers.active.env]\nB="b"\n[mcp_servers.inactive]\nargs=["x"]\n');
  const report = setup(options);
  expect(report.servers).toEqual(['active']);
  expect(report.files).toHaveLength(4);
  const project = parseToml(readFileSync(local, 'utf8')) as unknown as {
    mcp_servers: Record<string, { args: string[] }>;
  };
  const profile = loadConfig(project.mcp_servers[GATEWAY].args[3]);
  expect(profile.servers.active.env).toEqual({ A: 'a', B: 'b' });
  expect(profile.servers.inactive.enabled).toBe(false);
  expect(setup(options).action).toBe('already configured');
});
it('replaces a Kiro project server and retains prior migration journals', () => {
  const options = { harness: 'kiro' as const, ...locations() };
  const [user, local] = harnessPaths('kiro', options.project, options.home, options.env);
  write(
    user,
    JSON.stringify({ mcpServers: { same: { command: 'node' }, other: { command: 'node' } } }),
  );
  write(
    local,
    JSON.stringify({
      mcpServers: { same: { url: 'https://example.com/mcp' }, other: { disabled: true } },
    }),
  );
  const report = setup(options);
  const parsed = JSON.parse(readFileSync(local, 'utf8'));
  expect(parsed.mcpServers[GATEWAY]).toMatchObject({
    command: process.execPath,
    disabled: false,
    autoApprove: [],
    requestTimeout: 180000,
  });
  expect(parsed.mcpServers[GATEWAY].args.slice(1, 3)).toEqual(['serv', '--config']);
  expect(parsed.mcpServers[GATEWAY].args[4]).toBe('--profile');
  const config = loadConfig(parsed.mcpServers[GATEWAY].args[3]);
  expect(config.servers.same.url).toBe('https://example.com/mcp');
  expect(config.servers.same.command).toBeUndefined();
  expect(config.servers.other.enabled).toBe(false);
  expect(report.files).toHaveLength(4);
  const updated = JSON.parse(readFileSync(user, 'utf8'));
  updated.mcpServers.added = { command: 'node' };
  write(user, JSON.stringify(updated));
  expect(setup(options).action).toBe('migrated');
  expect(setup({ ...options, undo: true }).action).toBe('undone');
});
it('forwards credentials to the gateway and never writes their resolved values', () => {
  const options = { harness: 'codex' as const, ...locations() };
  const [user, local] = harnessPaths('codex', options.project, options.home, options.env);
  write(
    user,
    '[mcp_servers.global]\ncommand="node"\nenv_vars=["TOKEN"]\n[mcp_servers.remote]\nurl="https://example.com"\nbearer_token_env_var="AUTH"\n[mcp_servers.remote.env_http_headers]\nX="HEADER"\n',
  );
  write(local, '[mcp_servers.local]\ncommand="node"\nenv_vars=["PROJECT_TOKEN"]\n');
  setup(options);
  const globals = parseToml(readFileSync(user, 'utf8')) as unknown as {
    mcp_servers: Record<string, unknown>;
  };
  const project = parseToml(readFileSync(local, 'utf8')) as unknown as {
    mcp_servers: Record<string, unknown>;
  };
  expect(globals.mcp_servers[GATEWAY]).toMatchObject({
    env: { MCP_TO_CODEMODE_HOME: options.state },
    env_vars: ['AUTH', 'HEADER', 'TOKEN'],
    startup_timeout_sec: 180,
    tool_timeout_sec: 180,
    enabled: true,
    default_tools_approval_mode: 'prompt',
  });
  expect(project.mcp_servers[GATEWAY]).toMatchObject({
    env_vars: ['AUTH', 'HEADER', 'PROJECT_TOKEN', 'TOKEN'],
  });
  const kiro = { harness: 'kiro' as const, ...locations() };
  const [kiroPath] = harnessPaths('kiro', kiro.project, kiro.home, kiro.env);
  write(
    kiroPath,
    JSON.stringify({
      mcpServers: {
        x: {
          url: 'https://example.com',
          headers: { Authorization: `Bearer \${API_TOKEN}` },
          env: { Y: `\${OTHER_TOKEN}` },
        },
      },
    }),
  );
  setup(kiro);
  expect(JSON.parse(readFileSync(kiroPath, 'utf8')).mcpServers[GATEWAY]).toMatchObject({
    env: {
      MCP_TO_CODEMODE_HOME: kiro.state,
      API_TOKEN: `\${API_TOKEN}`,
      OTHER_TOKEN: `\${OTHER_TOKEN}`,
    },
    autoApprove: [],
    timeout: 180000,
    requestTimeout: 180000,
    disabled: false,
  });
});
it('validates malformed documents and normalizes explicit error messages', () => {
  const options = { harness: 'kiro' as const, ...locations() };
  const [path] = harnessPaths('kiro', options.project, options.home, options.env);
  for (const raw of [
    'null',
    '[]',
    '"string"',
    '{"mcpServers":[]}',
    '{"mcpServers":{"bad":null}}',
    '{"mcpServers":{"bad":"x"}}',
  ]) {
    write(path, raw);
    expect(() => setup({ ...options, dryRun: true })).toThrow('Expected configuration object');
  }
  expect(() => normalize('codex', { command: 'x', oauth: {} })).toThrow(
    'Unsupported server settings: oauth',
  );
  expect(() => normalize('codex', { command: 'x', environment_id: 'remote' })).toThrow(
    'Unsupported executor or exposure settings',
  );
  expect(() =>
    normalize('codex', { command: 'x', tools: { a: { output_token_limit: 123 } } }),
  ).toThrow('Unsupported per-tool settings');
  expect(() => normalize('codex', { command: 'x', startup_readiness: 'catalog' })).toThrow(
    'Unsupported harness-specific startup or schema settings',
  );
  expect(() =>
    normalize('codex', { command: 'x', env_vars: [{ name: 'x', source: 'remote' }] }),
  ).toThrow('Remote environment variables are unsupported');
});
it('stores exact profile identities, lock recovery, migration modes and journal ordering', async () => {
  const { createHash } = await import('node:crypto');
  const { chmodSync } = await import('node:fs');
  const options = { harness: 'codex' as const, ...locations() };
  const [user, local] = harnessPaths('codex', options.project, options.home, options.env);
  write(user, '[mcp_servers.global]\ncommand="node"\n');
  chmodSync(user, 0o640);
  write(local, '[mcp_servers.local]\ncommand="node"\n');
  const key = createHash('sha256').update(options.project).digest('hex').slice(0, 20);
  const userProfile = join(options.state, 'profiles', 'codex-user.json'),
    localProfile = join(options.state, 'profiles', `codex-${key}.json`),
    journalDir = join(options.state, 'backups', `codex-all-${key}`);
  write(join(options.state, 'setup.lock'), '99999999');
  const report = setup(options);
  expect(existsSync(join(options.state, 'setup.lock'))).toBe(false);
  expect(report).toEqual({
    action: 'migrated',
    servers: ['global', 'local'],
    files: [userProfile, user, localProfile, local],
    profiles: [userProfile, localProfile],
  });
  if (process.platform !== 'win32') expect(statSync(user).mode & 0o777).toBe(0o640);
  const files = readdirSync(journalDir);
  expect(files).toHaveLength(1);
  const journal = join(journalDir, files[0]);
  if (process.platform !== 'win32') expect(statSync(journal).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(journal, 'utf8')).status).toBe('complete');
  write(join(journalDir, 'not-a-journal.txt'), 'invalid');
  expect(setup({ ...options, undo: true }).files).toEqual([userProfile, user, localProfile, local]);
  if (process.platform !== 'win32') expect(statSync(user).mode & 0o777).toBe(0o640);
  expect(JSON.parse(readFileSync(journal, 'utf8')).status).toBe('undone');
  expect(setup({ ...options, undo: true })).toEqual({ action: 'nothing to undo', files: [] });
});
it('handles partial Kiro overrides, gateway collisions, and local header references', () => {
  const options = { harness: 'kiro' as const, ...locations() };
  const [user, local] = harnessPaths('kiro', options.project, options.home, options.env);
  write(
    user,
    JSON.stringify({
      mcpServers: {
        a: { command: 'node' },
        b: { disabled: true },
        auth: {
          url: 'https://example.com',
          env: { LOCAL: `\${ORIGIN}` },
          headers: { X: `\${LOCAL}` },
        },
      },
    }),
  );
  write(local, JSON.stringify({ mcpServers: { a: { disabledTools: ['blocked'] } } }));
  expect(() => setup({ ...options, scope: 'project' })).toThrow(
    'Migrate user configuration first or use --scope all',
  );
  setup(options);
  const parsed = JSON.parse(readFileSync(user, 'utf8'));
  expect(parsed.mcpServers[GATEWAY].env).toEqual({
    MCP_TO_CODEMODE_HOME: options.state,
    ORIGIN: `\${ORIGIN}`,
  });
  const project = JSON.parse(readFileSync(local, 'utf8'));
  expect(loadConfig(project.mcpServers[GATEWAY].args[3]).servers.a).toMatchObject({
    command: 'node',
    disabledTools: ['blocked'],
  });
  parsed.mcpServers[GATEWAY].args = ['unrelated'];
  write(user, JSON.stringify(parsed));
  expect(() => setup(options)).toThrow(`Gateway name already in use: ${user}`);
});
it('recovers partially written migration journals without clobbering unrelated edits', () => {
  const root = temporary(),
    backups = join(root, 'backups'),
    directory = join(backups, 'txn'),
    one = join(root, 'one'),
    two = join(root, 'two');
  write(one, 'old');
  write(two, 'old');
  const changes: Change[] = [
    { path: one, before: encode('old'), after: encode('new'), beforeMode: 0o600, afterMode: 0o600 },
    { path: two, before: encode('old'), after: encode('new'), beforeMode: 0o600, afterMode: 0o600 },
  ];
  persist(directory, changes);
  const file = readdirSync(directory)[0];
  const path = join(directory, file);
  const record = JSON.parse(readFileSync(path, 'utf8'));
  record.status = 'pending';
  write(path, JSON.stringify(record));
  write(one, 'old');
  write(two, 'third-party');
  expect(() => recover(backups)).toThrow(`Configuration changed since migration: ${two}`);
  expect(readFileSync(one, 'utf8')).toBe('old');
  expect(readFileSync(two, 'utf8')).toBe('third-party');
  write(two, 'new');
  recover(backups);
  expect(readFileSync(two, 'utf8')).toBe('old');
  expect(JSON.parse(readFileSync(path, 'utf8')).status).toBe('rolled_back');
});
it('redacts malformed harness configuration parse errors', () => {
  const options = { harness: 'kiro' as const, ...locations() };
  const [path] = harnessPaths('kiro', options.project, options.home, options.env);
  write(path, '{"env":"secret"');
  expect(() => setup({ ...options, dryRun: true })).toThrow('Invalid harness configuration');
});

it('opens migrated project and user profiles before an unrelated manual configuration', () => {
  const loc = locations();
  const manual = join(loc.state, 'config.json');
  write(manual, '{}');
  expect(defaultConfigPath(loc.state, loc.project)).toBe(manual);
  const codex = { harness: 'codex' as const, ...loc };
  const kiro = { harness: 'kiro' as const, ...loc };
  const [codexUser, codexProject] = harnessPaths('codex', loc.project, loc.home, loc.env);
  const [kiroUser, kiroProject] = harnessPaths('kiro', loc.project, loc.home, loc.env);
  write(kiroUser, '{"mcpServers":{"kiro":{"command":"node"}}}');
  const kiroReport = setup(kiro);
  const kiroProfile = join(loc.state, 'profiles', 'kiro-user.json');
  expect(kiroReport).toMatchObject({ profiles: [kiroProfile] });
  expect(defaultConfigPath(loc.state, loc.project)).toBe(kiroProfile);
  write(
    codexUser,
    '[mcp_servers.strands]\ncommand="node"\n[mcp_servers.terraform]\ncommand="docker"\n',
  );
  const userProfile = join(loc.state, 'profiles', 'codex-user.json');
  expect(setup(codex)).toMatchObject({
    profiles: [userProfile],
    servers: ['strands', 'terraform'],
  });
  expect(defaultConfigPath(loc.state, loc.project)).toBe(userProfile);
  expect(setup(codex)).toMatchObject({ action: 'already configured', profiles: [userProfile] });
  write(kiroProject, '{"mcpServers":{"project":{"command":"node"}}}');
  const kiroLocal = setup(kiro).profiles?.[1];
  expect(kiroLocal).toBeDefined();
  expect(defaultConfigPath(loc.state, join(loc.project, 'nested'))).toBe(kiroLocal);
  write(codexProject, '[mcp_servers.project]\ncommand="node"\n');
  const codexLocal = setup(codex).profiles?.[1];
  expect(codexLocal).toBeDefined();
  expect(defaultConfigPath(loc.state, loc.project)).toBe(codexLocal);
  expect(defaultConfigPath(loc.state, join(loc.project, 'nested', 'deep'))).toBe(codexLocal);
  expect(defaultConfigPath(loc.state, join(loc.home, 'unrelated'))).toBe(userProfile);
  expect(loadConfig(userProfile).servers.strands.enabled).toBe(true);
  expect(loadConfig(userProfile).servers.terraform.enabled).toBe(true);
});
