import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';

const Positive = z.number().finite().positive();
const Strings = z.record(z.string(), z.string());
export const ServerSchema = z
  .strictObject({
    transport: z.enum(['stdio', 'http', 'sse']).default('stdio'),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    cwd: z.string().optional(),
    env: Strings.default({}),
    envVars: z.array(z.string()).default([]),
    url: z.string().optional(),
    headers: Strings.default({}),
    envHeaders: Strings.default({}),
    bearerTokenEnvVar: z.string().optional(),
    expandEnv: z.boolean().default(false),
    expandConnection: z.boolean().optional(),
    enabled: z.boolean().default(true),
    enabledTools: z.array(z.string()).optional(),
    disabledTools: z.array(z.string()).default([]),
    globToolFilters: z.boolean().optional(),
    startupTimeoutMs: Positive.default(10_000),
    toolTimeoutMs: Positive.default(60_000),
    parallel: z.boolean().default(false),
    required: z.boolean().default(false),
  })
  .superRefine((config, ctx) => {
    if (!config.enabled) return;
    if (config.transport === 'stdio') {
      if (
        !config.command ||
        config.url ||
        Object.keys(config.headers).length ||
        Object.keys(config.envHeaders).length ||
        config.bearerTokenEnvVar
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Stdio requires a command and cannot use HTTP settings',
        });
      }
    } else {
      let url: URL | undefined;
      try {
        url = new URL(
          config.expandConnection
            ? (config.url ?? '').replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, 'placeholder')
            : (config.url ?? ''),
        );
      } catch {
        /* Invalid URL is handled below. */
      }
      if (
        !url ||
        !['https:', 'http:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        config.command ||
        config.args.length ||
        config.cwd
      ) {
        ctx.addIssue({
          code: 'custom',
          message:
            'HTTP/SSE requires an HTTP(S) URL without embedded credentials or command settings',
        });
      }
    }
  });
export type ServerConfig = z.infer<typeof ServerSchema>;

export const LimitsSchema = z.strictObject({
  deadlineMs: Positive.default(120_000),
  cpuMs: Positive.default(5_000),
  memoryBytes: Positive.int().default(64 * 1024 * 1024),
  maxCalls: Positive.int().default(128),
  maxCodeBytes: Positive.int().default(64 * 1024),
  maxResultBytes: Positive.int().default(8 * 1024 * 1024),
  maxOutputBytes: Positive.int().default(256 * 1024),
  catalogTtlMs: Positive.default(60_000),
  parallelServers: Positive.int().default(8),
});
export type Limits = z.infer<typeof LimitsSchema>;
export const ConfigSchema = z.strictObject({
  version: z.literal(1).default(1),
  parent: z.string().optional(),
  servers: z.record(z.string().min(1), ServerSchema).default({}),
  limits: LimitsSchema.default(LimitsSchema.parse({})),
});
export type Config = z.infer<typeof ConfigSchema>;

// OpenClaw supports wildcard tool names. Match '*' without interpreting
// regular expression metacharacters or backtracking on untrusted tool names.
function matchesTool(pattern: string, name: string, glob: boolean): boolean {
  if (!glob || !pattern.includes('*')) return pattern === name;
  const segments = pattern.split('*');
  const first = segments.shift() as string;
  const last = segments.pop() as string;
  if (!name.startsWith(first) || !name.endsWith(last)) return false;
  let offset = first.length;
  const end = name.length - last.length;
  for (const segment of segments) {
    const index = name.indexOf(segment, offset);
    if (index < 0) return false;
    offset = index + segment.length;
  }
  return offset <= end;
}
export function permits(config: ServerConfig, name: string): boolean {
  const matches = (pattern: string) => matchesTool(pattern, name, config.globToolFilters ?? false);
  return (
    config.enabled &&
    !config.disabledTools.some(matches) &&
    (config.enabledTools === undefined || config.enabledTools.some(matches))
  );
}
export function requireEnv(name: string, env = process.env): string {
  const value = env[name];
  if (value === undefined) throw new Error(`Missing environment variable: ${name}`);
  return value;
}
export function expand(value: string, enabled: boolean, env = process.env): string {
  return enabled
    ? value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => requireEnv(name, env))
    : value;
}
export function environment(config: ServerConfig, env = process.env): Record<string, string> {
  const forwarded = config.envVars.flatMap((name) =>
    env[name] === undefined ? [] : [[name, env[name]]],
  );
  return Object.fromEntries([
    ...forwarded,
    ...Object.entries(config.env).map(([key, value]) => [
      key,
      expand(value, config.expandEnv, env),
    ]),
  ]);
}
export function headers(config: ServerConfig, env = process.env): Record<string, string> {
  const variables = { ...env, ...environment(config, env) };
  const result = new Headers();
  for (const [key, value] of Object.entries(config.headers))
    result.set(key, expand(value, config.expandEnv, variables));
  for (const [key, value] of Object.entries(config.envHeaders))
    result.set(key, requireEnv(value, variables));
  if (config.bearerTokenEnvVar)
    result.set('Authorization', `Bearer ${requireEnv(config.bearerTokenEnvVar, variables)}`);
  return Object.fromEntries(result);
}
export function stateDirectory(env = process.env, home = homedir(), os = platform()): string {
  if (os === 'win32' && !env.MCP_TO_CODEMODE_HOME) {
    const legacy = resolve(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'mcp-to-codemode');
    const native = resolve(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'mcp-to-codemode');
    return !existsSync(native) && existsSync(legacy) ? legacy : native;
  }
  return resolve(
    env.MCP_TO_CODEMODE_HOME ??
      (os === 'darwin'
        ? join(home, 'Library', 'Application Support', 'mcp-to-codemode')
        : join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'mcp-to-codemode')),
  );
}
export function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(path, 0o700);
}
export function readOptional(path: string): Buffer | undefined {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`Refusing symbolic link: ${path}`);
    return readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}
export function atomicWrite(path: string, data: Buffer | string, mode = 0o600): void {
  readOptional(path);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.m2c-${randomUUID()}`);
  const fd = openSync(temporary, 'wx', mode);
  try {
    try {
      if (process.platform !== 'win32') fchmodSync(fd, mode);
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}
export function readConfig(path: string): Config {
  const contents = readFileSync(path, 'utf8');
  let value: unknown;
  try {
    value = JSON.parse(contents.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Invalid gateway configuration JSON');
  }
  return ConfigSchema.parse(value);
}
export function loadConfig(path: string, ancestors = new Set<string>()): Config {
  const absolute = resolve(path);
  if (ancestors.has(absolute)) throw new Error('Configuration inheritance cycle');
  const local = readConfig(absolute);
  if (!local.parent) return local;
  const parent = loadConfig(
    resolve(dirname(absolute), local.parent),
    new Set([...ancestors, absolute]),
  );
  return { ...local, servers: { ...parent.servers, ...local.servers } };
}
