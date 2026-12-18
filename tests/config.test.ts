import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  atomicWrite,
  ConfigSchema,
  environment,
  expand,
  headers,
  loadConfig,
  permits,
  privateDirectory,
  readOptional,
  requireEnv,
  ServerSchema,
  stateDirectory,
} from '../src/config.ts';
import { temporary } from './helpers.ts';

describe('configuration', () => {
  it('validates transports and limits', () => {
    expect(ServerSchema.parse({ command: 'node' }).transport).toBe('stdio');
    for (const input of [
      {},
      { command: 'node', url: 'https://test.invalid' },
      { command: 'node', headers: { x: 'y' } },
      { command: 'node', envHeaders: { x: 'Y' } },
      { command: 'node', bearerTokenEnvVar: 'TOKEN' },
      { transport: 'http' },
      { transport: 'http', url: 'ftp://example.com' },
      { transport: 'http', url: 'http://user:pass@example.com' },
      { transport: 'sse', url: 'https://example.com', args: ['x'] },
      { transport: 'http', url: 'https://example.com', command: 'x' },
      { transport: 'sse', url: 'https://example.com', cwd: '/tmp' },
    ])
      expect(() => ServerSchema.parse(input)).toThrow();
    expect(ServerSchema.parse({ enabled: false }).enabled).toBe(false);
    expect(() => ConfigSchema.parse({ version: 2 })).toThrow();
    expect(() => ConfigSchema.parse({ limits: { maxCalls: 0 } })).toThrow();
  });
  it('enforces explicit permissions and expands credential references', () => {
    const env = { TOKEN: 'secret', OPTIONAL: 'pass', OTHER: 'x' };
    const config = ServerSchema.parse({
      command: 'node',
      envVars: ['OPTIONAL', 'MISSING'],
      env: { KEY: `\${TOKEN}`, RAW: 'literal' },
      expandEnv: true,
      enabledTools: ['a', 'b'],
      disabledTools: ['b'],
    });
    expect(environment(config, env)).toEqual({ OPTIONAL: 'pass', KEY: 'secret', RAW: 'literal' });
    expect(permits(config, 'a')).toBe(true);
    expect(permits(config, 'b')).toBe(false);
    expect(permits(config, 'c')).toBe(false);
    expect(permits(ServerSchema.parse({ command: 'x' }), 'x')).toBe(true);
    expect(permits(ServerSchema.parse({ enabled: false }), 'x')).toBe(false);
    expect(expand(`\${TOKEN}`, false, env)).toBe(`\${TOKEN}`);
    expect(() => requireEnv('MISSING', env)).toThrow('Missing environment variable: MISSING');
    expect(
      headers(
        ServerSchema.parse({
          transport: 'http',
          url: 'https://example.com',
          headers: { Authorization: 'old', X: `\${TOKEN}` },
          envHeaders: { Y: 'OTHER' },
          bearerTokenEnvVar: 'TOKEN',
          expandEnv: true,
        }),
        env,
      ),
    ).toEqual({ authorization: 'Bearer secret', x: 'secret', y: 'x' });
    expect(
      headers(
        ServerSchema.parse({
          transport: 'sse',
          url: 'https://example.com',
          headers: { X: 'static' },
        }),
        env,
      ),
    ).toEqual({ x: 'static' });
  });
  it('stores private files and overlays project configuration', () => {
    const path = temporary();
    privateDirectory(path);
    expect(statSync(path).mode & 0o777).toBe(0o700);
    const user = join(path, 'user.json'),
      project = join(path, 'project.json');
    atomicWrite(user, JSON.stringify({ servers: { a: { command: 'x' }, b: { command: 'y' } } }));
    atomicWrite(
      project,
      JSON.stringify({
        parent: 'user.json',
        servers: { a: { enabled: false }, c: { command: 'z' } },
      }),
    );
    expect(statSync(user).mode & 0o777).toBe(0o600);
    expect(Object.keys(loadConfig(project).servers)).toEqual(['a', 'b', 'c']);
    expect(loadConfig(project).servers.a.enabled).toBe(false);
    atomicWrite(user, JSON.stringify({ parent: 'project.json' }));
    expect(() => loadConfig(project)).toThrow('inheritance cycle');
    const link = join(path, 'link');
    symlinkSync(user, link);
    expect(() => atomicWrite(link, 'bad')).toThrow('symbolic link');
    expect(readOptional(join(path, 'missing'))).toBeUndefined();
    const nested = join(path, 'nested', 'file');
    atomicWrite(nested, 'abc', 0o640);
    expect(readFileSync(nested, 'utf8')).toBe('abc');
    expect(existsSync(nested)).toBe(true);
    writeFileSync(project, '{}');
    expect(loadConfig(project).version).toBe(1);
  });
  it('selects state location', () => {
    expect(stateDirectory({ MCP_TO_CODEMODE_HOME: '/private/test' }, '/home', 'linux')).toBe(
      '/private/test',
    );
    expect(stateDirectory({ XDG_CONFIG_HOME: '/xdg' }, '/home', 'linux')).toBe(
      '/xdg/mcp-to-codemode',
    );
    expect(stateDirectory({}, '/home', 'linux')).toBe('/home/.config/mcp-to-codemode');
    expect(stateDirectory({}, '/home', 'darwin')).toBe(
      '/home/Library/Application Support/mcp-to-codemode',
    );
  });
});

it('locks down public default settings and rejects malformed values', () => {
  expect(ConfigSchema.parse({})).toEqual({
    version: 1,
    servers: {},
    limits: {
      deadlineMs: 120000,
      cpuMs: 5000,
      memoryBytes: 67108864,
      maxCalls: 128,
      maxCodeBytes: 65536,
      maxResultBytes: 8388608,
      maxOutputBytes: 262144,
      catalogTtlMs: 60000,
      parallelServers: 8,
    },
  });
  expect(ServerSchema.parse({ command: 'node' })).toEqual({
    transport: 'stdio',
    command: 'node',
    args: [],
    env: {},
    envVars: [],
    headers: {},
    envHeaders: {},
    expandEnv: false,
    enabled: true,
    disabledTools: [],
    startupTimeoutMs: 10000,
    toolTimeoutMs: 60000,
    parallel: false,
    required: false,
  });
  for (const value of [0, -1, Infinity, NaN])
    expect(() => ConfigSchema.parse({ limits: { deadlineMs: value } })).toThrow();
  expect(() => ConfigSchema.parse({ unknown: true })).toThrow();
  expect(() => ServerSchema.parse({ command: 'node', unexpected: 'test' })).toThrow();
  expect(() => ServerSchema.parse({ command: '' })).toThrow();
  expect(() => ServerSchema.parse({ transport: 'unsupported' })).toThrow();
});
it('does not disclose invalid configuration bytes', () => {
  const path = join(temporary(), 'bad.json');
  writeFileSync(path, '{"env":"private"');
  expect(() => loadConfig(path)).toThrow('Invalid gateway configuration JSON');
});
