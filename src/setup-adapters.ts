import { existsSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import JSON5 from 'json5';
import { type ParseError, parse as parseJsonc } from 'jsonc-parser';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { type ServerConfig, ServerSchema } from './config.ts';

export const harnesses = [
  'codex',
  'kiro',
  'claude',
  'grok',
  'copilot',
  'vscode',
  'hermes',
  'openclaw',
  'cursor',
  'gemini',
] as const;
export type Harness = (typeof harnesses)[number];
export type Obj = Record<string, unknown>;
export function object(value: unknown): Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Expected configuration object');
  return value as Obj;
}
export const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
export const userOnly = (harness: Harness) => harness === 'hermes' || harness === 'openclaw';
const toml = (harness: Harness) => harness === 'codex' || harness === 'grok';
const enabledFlag = (harness: Harness) =>
  ['codex', 'grok', 'hermes', 'openclaw', 'copilot'].includes(harness);
export function disabled(harness: Harness, entry: Obj): boolean {
  const key = enabledFlag(harness) ? 'enabled' : harness === 'kiro' ? 'disabled' : undefined;
  if (!key || entry[key] === undefined) return false;
  if (typeof entry[key] !== 'boolean') throw new Error('Invalid server enablement setting');
  return key === 'enabled' ? entry[key] === false : entry[key] === true;
}
export function disable(harness: Harness, entries: Obj, name: string) {
  if (enabledFlag(harness)) object(entries[name]).enabled = false;
  else if (harness === 'kiro') object(entries[name]).disabled = true;
  else delete entries[name];
}
export function harnessPaths(
  harness: Harness,
  project: string,
  home = homedir(),
  env = process.env,
  os = platform(),
): [string, string] {
  switch (harness) {
    case 'codex':
      return [
        join(env.CODEX_HOME ?? join(home, '.codex'), 'config.toml'),
        join(project, '.codex', 'config.toml'),
      ];
    case 'kiro':
      return [
        join(home, '.kiro', 'settings', 'mcp.json'),
        join(project, '.kiro', 'settings', 'mcp.json'),
      ];
    case 'claude':
      return [join(env.CLAUDE_CONFIG_DIR ?? home, '.claude.json'), join(project, '.mcp.json')];
    case 'grok':
      return [
        join(env.GROK_HOME ?? join(home, '.grok'), 'config.toml'),
        join(project, '.grok', 'config.toml'),
      ];
    case 'copilot': {
      const root = join(project, '.mcp.json');
      const github = join(project, '.github', 'mcp.json');
      return [
        join(env.COPILOT_HOME ?? join(home, '.copilot'), 'mcp-config.json'),
        !existsSync(root) && existsSync(github) ? github : root,
      ];
    }
    case 'vscode': {
      const config =
        os === 'win32'
          ? (env.APPDATA ?? join(home, 'AppData', 'Roaming'))
          : os === 'darwin'
            ? join(home, 'Library', 'Application Support')
            : (env.XDG_CONFIG_HOME ?? join(home, '.config'));
      return [join(config, 'Code', 'User', 'mcp.json'), join(project, '.vscode', 'mcp.json')];
    }
    case 'hermes': {
      const path = join(env.HERMES_HOME ?? join(home, '.hermes'), 'config.yaml');
      return [path, path];
    }
    case 'openclaw': {
      const path =
        env.OPENCLAW_CONFIG_PATH ??
        join(
          env.OPENCLAW_STATE_DIR ?? join(env.OPENCLAW_HOME ?? home, '.openclaw'),
          'openclaw.json',
        );
      return [path, path];
    }
    case 'cursor':
      return [join(home, '.cursor', 'mcp.json'), join(project, '.cursor', 'mcp.json')];
    case 'gemini':
      return [
        join(env.GEMINI_CLI_HOME ?? home, '.gemini', 'settings.json'),
        join(project, '.gemini', 'settings.json'),
      ];
  }
}
export function parseDocument(harness: Harness, bytes?: Buffer): Obj {
  let value: unknown = {};
  if (bytes) {
    const contents = bytes.toString().replace(/^\uFEFF/, '');
    try {
      if (toml(harness)) value = parseToml(contents);
      else if (harness === 'hermes') value = parseYaml(contents) ?? {};
      else if (harness === 'openclaw') value = JSON5.parse(contents);
      else if (['vscode', 'copilot', 'gemini'].includes(harness)) {
        const errors: ParseError[] = [];
        value = parseJsonc(contents, errors, { allowTrailingComma: true });
        if (errors.length) throw new Error('Invalid JSONC');
      } else value = JSON.parse(contents);
    } catch {
      throw new Error('Invalid harness configuration');
    }
  }
  return object(value);
}
export function serialize(harness: Harness, data: Obj): string {
  if (toml(harness)) return stringifyToml(data);
  if (harness === 'hermes') return stringifyYaml(data);
  return json(data);
}
export function entriesFor(harness: Harness, data: Obj): Obj {
  const key =
    toml(harness) || harness === 'hermes'
      ? 'mcp_servers'
      : harness === 'vscode' || harness === 'openclaw'
        ? 'servers'
        : 'mcpServers';
  if (harness === 'openclaw') {
    data.mcp = object(data.mcp ?? {});
    if (Object.hasOwn(data, '$include') || Object.hasOwn(object(data.mcp), '$include'))
      throw new Error('Unsupported OpenClaw configuration include');
    data = object(data.mcp);
  }
  const entries = object(data[key] ?? {});
  if (Object.hasOwn(entries, '__proto__') || Object.hasOwn(entries, '$include'))
    throw new Error('Unsupported server name');
  data[key] = entries;
  return entries;
}

const common = ['command', 'args', 'cwd', 'env', 'url', 'headers', 'type'];
const fields: Record<Exclude<Harness, 'codex' | 'kiro'>, string[]> = {
  claude: [],
  grok: ['enabled', 'bearer_token_env_var', 'startup_timeout_sec', 'tool_timeout_sec'],
  copilot: ['enabled', 'tools', 'timeout'],
  vscode: [],
  hermes: ['enabled', 'tools', 'timeout', 'connect_timeout', 'supports_parallel_tool_calls'],
  openclaw: [
    'enabled',
    'transport',
    'toolFilter',
    'connectionTimeoutMs',
    'requestTimeoutMs',
    'supportsParallelToolCalls',
  ],
  cursor: [],
  gemini: ['httpUrl', 'timeout', 'includeTools', 'excludeTools', 'trust', 'description'],
};
function seconds(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number') throw new Error('Invalid timeout');
  return value * 1000;
}
function filter(value: unknown, harness: Harness): Obj {
  const result = object(value ?? {});
  const filters: Obj = {};
  for (const [key, list] of Object.entries(result)) {
    if (harness === 'hermes' && (key === 'prompts' || key === 'resources') && list === false)
      continue;
    if (key !== 'include' && key !== 'exclude') throw new Error('Unsupported tool filter');
    const names = harness === 'hermes' && typeof list === 'string' ? [list] : list;
    if (
      !Array.isArray(names) ||
      names.some(
        (name) =>
          typeof name !== 'string' ||
          /[?[\]]/.test(name) ||
          (harness === 'openclaw' && name.includes('__')),
      )
    )
      throw new Error('Unsupported tool filter pattern');
    filters[key] = names;
  }
  // Hermes uses the whitelist exclusively when both lists are set.
  if (harness === 'hermes' && filters.include !== undefined) delete filters.exclude;
  return filters;
}
function reference(harness: Harness, value: string): string {
  let normalized = value;
  if (harness === 'vscode' || harness === 'cursor' || harness === 'hermes')
    normalized = normalized.replace(
      /\$\{env[:.]([A-Za-z_][A-Za-z0-9_]*)\}/g,
      (_, name: string) => `\${${name}}`,
    );
  if (harness === 'copilot' || harness === 'gemini')
    normalized = normalized.replace(
      /\$([A-Za-z_][A-Za-z0-9_]*)/g,
      (_, name: string) => `\${${name}}`,
    );
  if (harness === 'gemini' && process.platform === 'win32')
    normalized = normalized.replace(
      /%([A-Za-z_][A-Za-z0-9_]*)%/g,
      (_, name: string) => `\${${name}}`,
    );
  if (/\$\{(?![A-Za-z_][A-Za-z0-9_]*\})|\{\{session_id\}\}/.test(normalized))
    throw new Error('Unsupported variable reference');
  return normalized;
}
function references(harness: Harness, value: unknown): unknown {
  if (typeof value === 'string') return reference(harness, value);
  if (Array.isArray(value)) return value.map((item) => references(harness, item));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, references(harness, item)]),
    );
  return value;
}
export function normalizeAdapter(
  harness: Exclude<Harness, 'codex' | 'kiro'>,
  input: Obj,
  project?: string,
): ServerConfig {
  const unsupported = Object.keys(input).filter(
    (key) => !common.includes(key) && !fields[harness].includes(key),
  );
  if (unsupported.length) throw new Error(`Unsupported server settings: ${unsupported.join(', ')}`);
  const raw = { ...input };
  for (const key of ['command', 'args', 'cwd', 'env', 'url', 'httpUrl', 'headers']) {
    if (Object.hasOwn(raw, key)) raw[key] = references(harness, raw[key]);
  }
  if (raw.url !== undefined && raw.httpUrl !== undefined) throw new Error('Conflicting URLs');
  const url = raw.httpUrl ?? raw.url;
  let transport =
    raw.transport ??
    raw.type ??
    (raw.command
      ? 'stdio'
      : harness === 'gemini'
        ? raw.httpUrl
          ? 'http'
          : 'sse'
        : typeof url === 'string' && /\/sse\/?(?:\?|$)/.test(url)
          ? 'sse'
          : 'http');
  if (transport === 'local') transport = 'stdio';
  if (transport === 'streamable-http') transport = 'http';
  const tools = filter(harness === 'hermes' ? raw.tools : raw.toolFilter, harness);
  let included = raw.includeTools ?? tools.include;
  if (harness === 'copilot' && raw.tools !== undefined) {
    if (!Array.isArray(raw.tools) || raw.tools.some((name) => typeof name !== 'string'))
      throw new Error('Invalid tools list');
    included = raw.tools.includes('*') ? undefined : raw.tools;
  }
  const cwd =
    typeof raw.cwd === 'string' && project && !isAbsolute(raw.cwd) && !raw.cwd.startsWith('${')
      ? resolve(project, raw.cwd)
      : raw.cwd;
  const startup =
    raw.connectionTimeoutMs ??
    (harness === 'hermes'
      ? seconds(raw.connect_timeout, 60_000)
      : harness === 'grok'
        ? seconds(raw.startup_timeout_sec, 30_000)
        : raw.timeout);
  const timeout =
    raw.requestTimeoutMs ??
    (harness === 'hermes'
      ? seconds(raw.timeout, 120_000)
      : harness === 'grok'
        ? seconds(raw.tool_timeout_sec, 6_000_000)
        : raw.timeout);
  return ServerSchema.parse({
    transport,
    command: raw.command,
    args: raw.args,
    cwd,
    url,
    env: raw.env,
    headers: raw.headers,
    bearerTokenEnvVar: raw.bearer_token_env_var,
    expandEnv: true,
    expandConnection: true,
    enabled: raw.enabled,
    enabledTools: included,
    disabledTools: raw.excludeTools ?? tools.exclude,
    globToolFilters: harness === 'openclaw' || harness === 'hermes' ? true : undefined,
    startupTimeoutMs: startup,
    toolTimeoutMs: timeout,
    parallel: raw.supports_parallel_tool_calls ?? raw.supportsParallelToolCalls,
  });
}
export function gatewaySettings(
  harness: Harness,
  entry: { command: string; args: string[]; env: Record<string, string> },
  variables: string[],
) {
  const env = {
    ...Object.fromEntries(
      variables.map((name) => [
        name,
        harness === 'cursor' || harness === 'vscode' ? `\${env:${name}}` : `\${${name}}`,
      ]),
    ),
    ...entry.env,
  };
  switch (harness) {
    case 'grok':
      return { ...entry, env, enabled: true, startup_timeout_sec: 180, tool_timeout_sec: 180 };
    case 'copilot':
      return { ...entry, env, type: 'stdio', tools: ['*'], enabled: true, timeout: 180000 };
    case 'hermes':
      return { ...entry, env, enabled: true, connect_timeout: 180, timeout: 180 };
    case 'openclaw':
      return {
        ...entry,
        env,
        enabled: true,
        connectionTimeoutMs: 180000,
        requestTimeoutMs: 180000,
      };
    case 'gemini':
      return { ...entry, env, trust: false, timeout: 180000 };
    default:
      return { ...entry, env, type: 'stdio' };
  }
}
