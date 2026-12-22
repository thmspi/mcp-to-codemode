import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  atomicWrite,
  ConfigSchema,
  privateDirectory,
  readConfig,
  readOptional,
  type ServerConfig,
  ServerSchema,
} from './config.ts';

export const GATEWAY = 'mcp_to_codemode';
export { type Harness, harnesses, harnessPaths } from './setup-adapters.ts';

import {
  disable,
  disabled,
  entriesFor,
  gatewaySettings,
  type Harness,
  harnesses,
  harnessPaths,
  json,
  normalizeAdapter,
  type Obj,
  object,
  parseDocument,
  serialize,
  userOnly,
} from './setup-adapters.ts';
export type Scope = 'user' | 'project' | 'all';
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 20);
function document(harness: Harness, bytes?: Buffer, project = false) {
  let data = parseDocument(harness, bytes);
  if (harness === 'copilot' && project && !Object.hasOwn(data, 'mcpServers'))
    data = { mcpServers: data };
  return { data, entries: entriesFor(harness, data), before: bytes?.toString('base64') ?? null };
}
const CODEX_FIELDS = new Set([
  'command',
  'args',
  'cwd',
  'env',
  'env_vars',
  'url',
  'http_headers',
  'env_http_headers',
  'bearer_token_env_var',
  'enabled',
  'enabled_tools',
  'disabled_tools',
  'startup_timeout_sec',
  'startup_timeout_ms',
  'tool_timeout_sec',
  'supports_parallel_tool_calls',
  'required',
  'default_tools_approval_mode',
  'tools',
  'startup_readiness',
  'environment_id',
  'omit_tools_from',
  'tool_input_schema_max_bytes',
]);
const KIRO_FIELDS = new Set([
  'command',
  'args',
  'env',
  'url',
  'headers',
  'type',
  'disabled',
  'autoApprove',
  'disabledTools',
  'requestTimeout',
  'timeout',
  'cwd',
]);
export function normalize(harness: Harness, raw: Obj, project?: string): ServerConfig {
  if (harness !== 'codex' && harness !== 'kiro') return normalizeAdapter(harness, raw, project);
  disabled(harness, raw);
  for (const key of ['startup_timeout_sec', 'tool_timeout_sec']) {
    if (raw[key] !== undefined && typeof raw[key] !== 'number') throw new Error('Invalid timeout');
  }
  const unsupported = Object.keys(raw).filter(
    (key) => !(harness === 'codex' ? CODEX_FIELDS : KIRO_FIELDS).has(key),
  );
  if (unsupported.length) throw new Error(`Unsupported server settings: ${unsupported.join(', ')}`);
  if (
    (raw.environment_id ?? 'local') !== 'local' ||
    (raw.omit_tools_from !== undefined &&
      (!Array.isArray(raw.omit_tools_from) || raw.omit_tools_from.length))
  )
    throw new Error('Unsupported executor or exposure settings');
  if (
    Object.values(object(raw.tools ?? {})).some(
      (value) =>
        Object.keys(object(value)).some((key) => key !== 'approval_mode') ||
        (Object.hasOwn(object(value), 'approval_mode') &&
          !['auto', 'prompt', 'approve'].includes(String(object(value).approval_mode))),
    )
  )
    throw new Error('Unsupported per-tool settings');
  if (
    raw.default_tools_approval_mode !== undefined &&
    !['auto', 'prompt', 'approve'].includes(String(raw.default_tools_approval_mode))
  )
    throw new Error('Unsupported tool approval mode');
  if (
    (raw.startup_readiness ?? 'connection') !== 'connection' ||
    raw.tool_input_schema_max_bytes !== undefined
  )
    throw new Error('Unsupported harness-specific startup or schema settings');
  const url = raw.url;
  let transport = raw.type ?? (url ? 'http' : 'stdio');
  if (transport === 'streamable-http') transport = 'http';
  if (
    typeof url === 'string' &&
    raw.type === undefined &&
    new URL(url).pathname.replace(/\/$/, '').endsWith('/sse')
  )
    transport = 'sse';
  const envVars = (raw.env_vars ?? []) as unknown[];
  const forwarded = envVars.map((value) => {
    if (typeof value === 'string') return value;
    const variable = object(value);
    if ((variable.source ?? 'local') !== 'local')
      throw new Error('Remote environment variables are unsupported');
    return variable.name;
  });
  const cwd =
    typeof raw.cwd === 'string' && project && !isAbsolute(raw.cwd)
      ? resolve(project, raw.cwd)
      : raw.cwd;
  const startupTimeoutMs =
    harness === 'kiro'
      ? (raw.timeout ?? 60_000)
      : (raw.startup_timeout_ms ?? Number(raw.startup_timeout_sec ?? 10) * 1000);
  const toolTimeoutMs =
    harness === 'kiro' ? (raw.requestTimeout ?? 60_000) : Number(raw.tool_timeout_sec ?? 60) * 1000;
  return ServerSchema.parse({
    transport,
    command: raw.command,
    args: raw.args,
    cwd,
    url,
    env: raw.env,
    envVars: forwarded,
    expandEnv: harness === 'kiro',
    headers: raw.http_headers ?? raw.headers,
    envHeaders: raw.env_http_headers,
    bearerTokenEnvVar: raw.bearer_token_env_var,
    enabledTools: raw.enabled_tools,
    disabledTools: raw.disabled_tools ?? raw.disabledTools,
    startupTimeoutMs,
    toolTimeoutMs,
    parallel: raw.supports_parallel_tool_calls,
    required: raw.required,
  });
}
export interface Change {
  path: string;
  before: string | null;
  after: string | null;
  beforeMode: number;
  afterMode: number;
}
interface Journal {
  status: 'pending' | 'complete' | 'undone' | 'rolled_back';
  changes: Change[];
}
function readEncoded(path: string): string | null {
  return readOptional(path)?.toString('base64') ?? null;
}
function mode(path: string): number {
  return existsSync(path) ? lstatSync(path).mode & 0o777 : 0o600;
}
function writeVersion(path: string, value: string | null, permissions: number): void {
  if (value === null) {
    if (readOptional(path) !== undefined) unlinkSync(path);
  } else atomicWrite(path, Buffer.from(value, 'base64'), permissions);
}
function restore(changes: Change[]): void {
  for (const change of changes) {
    const current = readEncoded(change.path);
    if (current !== change.before && current !== change.after)
      throw new Error(`Configuration changed since migration: ${change.path}`);
  }
  for (const change of [...changes].reverse())
    writeVersion(change.path, change.before, change.beforeMode);
}
function journalFiles(directory: string): string[] {
  return existsSync(directory)
    ? readdirSync(directory)
        .filter((name) => name.endsWith('.json'))
        .sort()
        .reverse()
        .map((name) => join(directory, name))
    : [];
}
function readJournal(path: string): Journal {
  return JSON.parse(readFileSync(path, 'utf8')) as Journal;
}
export function persist(directory: string, changes: Change[]): void {
  privateDirectory(directory);
  const path = join(directory, `${Date.now()}-${randomUUID()}.json`),
    journal: Journal = { status: 'pending', changes };
  atomicWrite(path, json(journal));
  const applied: Change[] = [];
  try {
    for (const change of changes) {
      if (readEncoded(change.path) !== change.before)
        throw new Error(`Configuration changed during migration: ${change.path}`);
      writeVersion(change.path, change.after, change.afterMode);
      applied.push(change);
    }
    journal.status = 'complete';
    atomicWrite(path, json(journal));
  } catch (error) {
    restore(applied);
    journal.status = 'rolled_back';
    atomicWrite(path, json(journal));
    throw error;
  }
}
export function recover(backups: string): void {
  if (!existsSync(backups)) return;
  for (const dir of readdirSync(backups))
    for (const path of journalFiles(join(backups, dir))) {
      const journal = readJournal(path);
      if (journal.status === 'pending') {
        restore(journal.changes);
        journal.status = 'rolled_back';
        atomicWrite(path, json(journal));
      }
    }
}
function undo(directory: string, dryRun: boolean, profiles: string) {
  for (const path of journalFiles(directory)) {
    const journal = readJournal(path);
    if (journal.status !== 'complete') continue;
    for (const change of journal.changes) {
      if (readEncoded(change.path) !== change.after)
        throw new Error(`Configuration changed since migration: ${change.path}`);
      if (change.before === null && dirname(change.path) === profiles && existsSync(profiles)) {
        const deleted = new Set(
          journal.changes.filter((item) => item.before === null).map((item) => item.path),
        );
        for (const name of readdirSync(profiles)) {
          const candidate = join(profiles, name);
          if (
            candidate.endsWith('.json') &&
            !deleted.has(candidate) &&
            readConfig(candidate).parent === change.path
          )
            throw new Error('Undo dependent project migrations first');
        }
      }
    }
    if (!dryRun) {
      journal.status = 'pending';
      atomicWrite(path, json(journal));
      restore(journal.changes);
      journal.status = 'undone';
      atomicWrite(path, json(journal));
    }
    return {
      action: dryRun ? 'preview undo' : 'undone',
      files: journal.changes.map((change) => change.path),
    };
  }
  return { action: 'nothing to undo', files: [] };
}
function gatewayEntry(
  harness: Harness,
  profile: string,
  name: string,
  servers: Record<string, ServerConfig> = {},
) {
  const cli = fileURLToPath(
    new URL(import.meta.url.endsWith('.ts') ? './cli.ts' : './cli.js', import.meta.url),
  );
  const entry = {
    command: process.execPath,
    args: [cli, 'serv', '--config', profile, '--profile', name],
    env: { MCP_TO_CODEMODE_HOME: dirname(dirname(profile)) },
  };
  const variables = new Set<string>();
  for (const server of Object.values(servers)) {
    if (!server.enabled) continue;
    for (const variable of server.envVars) variables.add(variable);
    for (const variable of [...Object.values(server.envHeaders), server.bearerTokenEnvVar]) {
      if (variable && !Object.hasOwn(server.env, variable)) variables.add(variable);
    }
    if (server.expandConnection) {
      for (const value of [server.command, server.cwd, server.url, ...server.args]) {
        for (const match of (value ?? '').matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g))
          variables.add(match[1]);
      }
    }
    if (server.expandEnv) {
      for (const value of Object.values(server.env)) {
        for (const match of value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g))
          variables.add(match[1]);
      }
      for (const value of Object.values(server.headers)) {
        for (const match of value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
          if (!Object.hasOwn(server.env, match[1])) variables.add(match[1]);
        }
      }
    }
  }
  variables.delete('MCP_TO_CODEMODE_HOME');
  if (harness !== 'codex' && harness !== 'kiro')
    return gatewaySettings(harness, entry, [...variables].sort());
  return harness === 'codex'
    ? {
        ...entry,
        env_vars: [...variables].sort(),
        enabled: true,
        startup_timeout_sec: 180,
        tool_timeout_sec: 180,
        default_tools_approval_mode: 'prompt',
      }
    : {
        ...entry,
        env: {
          ...Object.fromEntries(
            [...variables].sort().map((variable) => [variable, `\${${variable}}`]),
          ),
          ...entry.env,
        },
        disabled: false,
        autoApprove: [],
        timeout: 180000,
        requestTimeout: 180000,
      };
}
function change(
  path: string,
  after: string,
  permissions = 0o600,
  before = readEncoded(path),
): Change {
  return {
    path,
    before,
    after: Buffer.from(after).toString('base64'),
    beforeMode: mode(path),
    afterMode: permissions,
  };
}
function validateGateway(
  harness: Harness,
  entries: Obj,
  source: string,
  profile: string,
  profileName: string,
) {
  const gateway = gatewayEntry(harness, profile, profileName);
  if (Object.hasOwn(entries, GATEWAY)) {
    const old = object(entries[GATEWAY]);
    if (
      old.command !== gateway.command ||
      !Array.isArray(old.args) ||
      JSON.stringify(old.args.slice(1)) !== JSON.stringify(gateway.args.slice(1)) ||
      !existsSync(profile)
    )
      throw new Error(`Gateway name already in use: ${source}`);
  }
}
function planScope(
  harness: Harness,
  source: string,
  profile: string,
  profileName: string,
  parent?: string,
  project?: string,
  userEntries: Obj = {},
  inheritedProfiles: Record<string, ServerConfig> = {},
  sourceDocument = document(harness, readOptional(source)),
) {
  const { data, entries } = sourceDocument;
  const profileBefore = readEncoded(profile);
  const previous = profileBefore !== null ? readConfig(profile) : ConfigSchema.parse({});
  const imported = new Map(Object.entries(previous.servers));
  validateGateway(harness, entries, source, profile, profileName);
  const migrated: string[] = [];
  for (const [name, value] of Object.entries(entries)) {
    if (name === GATEWAY) continue;
    const raw = object(value);
    if (disabled(harness, raw)) {
      if (imported.has(name)) continue;
      if (harness === 'kiro' && !parent) {
        try {
          imported.set(name, { ...normalize(harness, raw, project), enabled: false });
          migrated.push(name);
        } catch {
          // Leave unsupported disabled definitions in Kiro's configuration.
        }
      } else if (harness !== 'codex' && harness !== 'kiro') {
        try {
          imported.set(name, normalize(harness, raw, project));
        } catch {
          // Disabled native connections cannot expose tools. Keep their original definition.
          imported.set(name, ServerSchema.parse({ enabled: false }));
        }
      } else if (parent) imported.set(name, ServerSchema.parse({ enabled: false }));
      continue;
    }
    const inherited = Object.hasOwn(userEntries, name) ? object(userEntries[name]) : {};
    if (
      harness === 'codex' &&
      raw.enabled === undefined &&
      inherited.enabled === false &&
      !inheritedProfiles[name]?.enabled &&
      !imported.get(name)?.enabled
    ) {
      if (parent) imported.set(name, ServerSchema.parse({ enabled: false }));
      continue;
    }
    try {
      // Codex layers nested connection tables. Kiro may replace a complete server,
      // while a partial override inherits omitted connection fields.
      const merged =
        harness !== 'codex' &&
        (harness !== 'kiro' || raw.command !== undefined || raw.url !== undefined)
          ? { ...raw }
          : { ...inherited, ...raw };
      if (harness === 'codex') {
        for (const key of ['env', 'http_headers', 'env_http_headers', 'tools']) {
          if (Object.hasOwn(inherited, key) && Object.hasOwn(raw, key))
            merged[key] = { ...object(inherited[key]), ...object(raw[key]) };
        }
      }
      imported.set(name, normalize(harness, merged, project));
    } catch {
      throw new Error(`Cannot migrate server ${name}: unsupported or invalid settings`);
    }
    disable(harness, entries, name);
    migrated.push(name);
  }
  const config = ConfigSchema.parse({ ...previous, parent, servers: Object.fromEntries(imported) });
  entries[GATEWAY] = gatewayEntry(harness, profile, profileName, {
    ...inheritedProfiles,
    ...config.servers,
  });
  const candidates = [
    change(profile, json(config), 0o600, profileBefore),
    change(source, serialize(harness, data), mode(source), sourceDocument.before),
  ];
  return { changes: candidates, migrated, config };
}
function acquire(path: string): () => void {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const pid = Number(readOptional(path)?.toString());
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Setup is locked');
    try {
      process.kill(pid, 0);
    } catch (probe) {
      if ((probe as NodeJS.ErrnoException).code === 'ESRCH') {
        unlinkSync(path);
        return acquire(path);
      }
      throw probe;
    }
    throw new Error('Setup is locked by another process');
  }
  writeFileSync(fd, String(process.pid));
  closeSync(fd);
  if (process.platform !== 'win32') chmodSync(path, 0o600);
  return () => unlinkSync(path);
}
export function defaultConfigPath(state: string, project = process.cwd()): string {
  const profiles = join(state, 'profiles');
  // Match a project profile from its root or any working directory below it.
  for (let directory = resolve(project); ; directory = dirname(directory)) {
    const key = digest(directory);
    for (const harness of harnesses) {
      const profile = join(profiles, `${harness}-${key}.json`);
      if (existsSync(profile)) return profile;
    }
    if (dirname(directory) === directory) break;
  }
  for (const harness of harnesses) {
    const profile = join(profiles, `${harness}-user.json`);
    if (existsSync(profile)) return profile;
  }
  return join(state, 'config.json');
}

export interface SetupOptions {
  harness: Harness;
  state: string;
  project: string;
  scope?: Scope;
  dryRun?: boolean;
  undo?: boolean;
  home?: string;
  env?: NodeJS.ProcessEnv;
}
export function setup(options: SetupOptions) {
  const {
    harness,
    state,
    scope = 'all',
    dryRun = false,
    home = homedir(),
    env = process.env,
  } = options;
  if (scope === 'project' && userOnly(harness))
    throw new Error('This agent supports user scope only');
  const project = resolve(options.project),
    [userPath, projectPath] = harnessPaths(harness, project, home, env);
  if (scope === 'project' && projectPath === userPath)
    throw new Error('User and project configuration paths coincide');
  const key = digest(project),
    profiles = join(state, 'profiles'),
    userProfile = join(profiles, `${harness}-user.json`),
    projectProfile = join(profiles, `${harness}-${key}.json`);
  const backups = join(state, 'backups'),
    directory = join(backups, `${harness}-${scope}${scope === 'user' ? '' : `-${key}`}`);
  const operate = () => {
    if (options.undo) return undo(directory, dryRun, profiles);
    const changes: Change[] = [],
      migrated: string[] = [],
      selectedProfiles: string[] = [];
    const userDocument = document(harness, readOptional(userPath));
    const userEntries = structuredClone(userDocument.entries);
    let localClaude: Obj | undefined;
    if (harness === 'claude') {
      const projects = object(userDocument.data.projects ?? {});
      const matching = Object.keys(projects).filter((path) => {
        if (!isAbsolute(path)) return false;
        return process.platform === 'win32'
          ? resolve(path).toLowerCase() === project.toLowerCase()
          : resolve(path) === project;
      });
      if (matching.length > 1) throw new Error('Conflicting Claude local project configurations');
      if (matching.length === 1) localClaude = object(projects[matching[0]]);
    }
    const localEntries = localClaude ? object(localClaude.mcpServers ?? {}) : {};
    if (Object.hasOwn(localEntries, '__proto__')) throw new Error('Unsupported server name');
    const claudeLocal = harness === 'claude' && Object.keys(localEntries).length > 0;
    const alternateCopilot =
      harness === 'copilot' &&
      projectPath === join(project, '.mcp.json') &&
      existsSync(join(project, '.github', 'mcp.json'));
    const checkRestrictions = (data: Obj) => {
      if (
        harness === 'grok' &&
        /MCPTool\(|"tool":"mcp"/i.test(JSON.stringify(data.permission ?? {}))
      )
        throw new Error('Unsupported Grok MCP permissions');
      if (
        harness === 'openclaw' &&
        /__/.test(JSON.stringify([data.tools, data.agents, object(data.gateway ?? {}).tools]))
      )
        throw new Error('Unsupported OpenClaw MCP tool policies');
      if (harness === 'gemini' && /mcp_/.test(JSON.stringify(data.tools ?? {})))
        throw new Error('Unsupported Gemini MCP tool policies');
      if (harness === 'vscode' && data.sandbox !== undefined)
        throw new Error('Unsupported VS Code MCP sandbox');
      if (harness === 'vscode' && Array.isArray(data.inputs) && data.inputs.length)
        throw new Error('Unsupported VS Code MCP inputs');
      if (
        harness === 'gemini' &&
        ['allowed', 'excluded', 'allowedServers', 'excludedServers', 'serverCommand'].some((key) =>
          Object.hasOwn(object(data.mcp ?? {}), key),
        )
      )
        throw new Error('Unsupported Gemini MCP restrictions');
      if (
        harness === 'claude' &&
        [
          'allowedMcpServers',
          'deniedMcpServers',
          'disabledMcpjsonServers',
          'disabledMcpServers',
        ].some((key) => Array.isArray(data[key]) && (data[key] as unknown[]).length)
      )
        throw new Error('Unsupported Claude MCP restrictions');
    };
    checkRestrictions(userDocument.data);
    if (localClaude) checkRestrictions(localClaude);
    if (harness === 'claude') {
      for (const path of [
        join(env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), 'settings.json'),
        join(project, '.claude', 'settings.json'),
        join(project, '.claude', 'settings.local.json'),
      ]) {
        const settings = parseDocument(harness, readOptional(path));
        checkRestrictions(settings);
        const permissions = object(settings.permissions ?? {});
        if (JSON.stringify(permissions).includes('mcp__'))
          throw new Error('Unsupported Claude MCP permissions');
      }
    }
    if (harness === 'gemini') {
      for (const root of [dirname(userPath), dirname(projectPath)]) {
        const policies = join(root, 'policies');
        if (!existsSync(policies)) continue;
        for (const name of readdirSync(policies).filter((file) => file.endsWith('.toml'))) {
          const bytes = readOptional(join(policies, name));
          const policy = parseDocument('codex', bytes);
          if (/"mcpName"|"mcp_|"toolAnnotations"/.test(JSON.stringify(policy)))
            throw new Error('Unsupported Gemini MCP tool policies');
        }
      }
    }
    let inheritedProfiles = existsSync(userProfile) ? readConfig(userProfile).servers : {};
    if (scope === 'user' || scope === 'all') {
      const plan = planScope(
        harness,
        userPath,
        userProfile,
        `${harness}-user`,
        undefined,
        undefined,
        {},
        {},
        userDocument,
      );
      changes.push(...plan.changes);
      migrated.push(...plan.migrated);
      selectedProfiles.push(userProfile);
      inheritedProfiles = plan.config.servers;
    }
    if (
      scope === 'project' ||
      (scope === 'all' && projectPath !== userPath && (existsSync(projectPath) || claudeLocal))
    ) {
      if (
        scope === 'project' &&
        Object.entries(userEntries).some(
          ([name, value]) => name !== GATEWAY && !disabled(harness, object(value)),
        )
      )
        throw new Error('Migrate user configuration first or use --scope all');
      if (scope === 'project' && Object.hasOwn(userEntries, GATEWAY))
        validateGateway(harness, userEntries, userPath, userProfile, `${harness}-user`);
      const parent = existsSync(userProfile) || scope === 'all' ? userProfile : undefined;
      const projectDocument = document(harness, readOptional(projectPath), true);
      checkRestrictions(projectDocument.data);
      const useLocal = claudeLocal && !existsSync(projectPath);
      const localDocument =
        useLocal && localClaude
          ? {
              data: userDocument.data,
              entries: entriesFor(harness, localClaude),
              before: userDocument.before,
            }
          : projectDocument;
      const extraPath = join(project, '.github', 'mcp.json');
      const extra = alternateCopilot ? document(harness, readOptional(extraPath), true) : undefined;
      if (extra) {
        if (Object.hasOwn(extra.entries, GATEWAY))
          throw new Error(`Gateway name already in use: ${extraPath}`);
        Object.assign(projectDocument.entries, { ...extra.entries, ...projectDocument.entries });
        for (const name of Object.keys(extra.entries)) delete extra.entries[name];
        changes.push(
          change(extraPath, serialize(harness, extra.data), mode(extraPath), extra.before),
        );
      }
      if (claudeLocal && !useLocal) {
        if (Object.hasOwn(localEntries, GATEWAY))
          throw new Error(`Gateway name already in use: ${userPath}`);
        Object.assign(projectDocument.entries, localEntries);
        if (localClaude) localClaude.mcpServers = {};
      }
      const plan = planScope(
        harness,
        useLocal ? userPath : projectPath,
        projectProfile,
        `${harness}-${key}`,
        parent,
        project,
        userEntries,
        inheritedProfiles,
        localDocument,
      );
      if (claudeLocal && !useLocal)
        plan.changes.push(
          change(
            userPath,
            serialize(harness, userDocument.data),
            mode(userPath),
            userDocument.before,
          ),
        );
      if (claudeLocal) {
        const previous = changes.findIndex((item) => item.path === userPath);
        if (previous !== -1) changes.splice(previous, 1);
      }
      changes.push(...plan.changes);
      migrated.push(...plan.migrated);
      selectedProfiles.push(projectProfile);
    }
    const pendingChanges = changes.filter((item) => item.before !== item.after);
    if (pendingChanges.length && !dryRun) {
      privateDirectory(profiles);
      persist(directory, pendingChanges);
    }
    return {
      action: dryRun ? 'preview' : pendingChanges.length ? 'migrated' : 'already configured',
      servers: [...new Set(migrated)].sort(),
      files: pendingChanges.map((item) => item.path),
      profiles: selectedProfiles,
    };
  };
  if (dryRun) return operate();
  privateDirectory(state);
  const release = acquire(join(state, 'setup.lock'));
  try {
    recover(backups);
    return operate();
  } finally {
    release();
  }
}
