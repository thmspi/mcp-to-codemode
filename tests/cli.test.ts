import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { expect, it, vi } from 'vitest';
import { formatStats, main, serve } from '../src/cli.ts';
import { ConfigSchema } from '../src/config.ts';
import { Gateway } from '../src/gateway.ts';
import { invocation, Stats } from '../src/stats.ts';
import { version } from '../src/version.ts';
import { temporary } from './helpers.ts';

it('provides help, version, setup and stats with parse errors', async () => {
  const state = temporary(),
    home = temporary();
  vi.stubEnv('MCP_TO_CODEMODE_HOME', state);
  vi.stubEnv('CODEX_HOME', home);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {}),
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await main([])).toBe(0);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining('Usage:'));
    expect(await main(['--help'])).toBe(0);
    expect(await main(['-h'])).toBe(0);
    expect(await main(['--version'])).toBe(0);
    expect(log).toHaveBeenLastCalledWith(version);
    writeFileSync(join(home, 'config.toml'), '[mcp_servers.x]\ncommand="node"\n');
    expect(await main(['setup', 'codex', '--scope', 'user', '--dry-run', '--project', home])).toBe(
      0,
    );
    expect(JSON.parse(log.mock.calls.at(-1)?.[0])).toMatchObject({
      action: 'preview',
      servers: ['x'],
    });
    expect(await main(['setup', 'codex', '--scope', 'user'])).toBe(0);
    expect(await main(['setup', 'codex', '--scope', 'user', '--undo'])).toBe(0);
    expect(
      await main([
        'stats',
        '--json',
        '--days',
        '7',
        '--model-latency',
        '2',
        '--profile',
        'example',
      ]),
    ).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)?.[0])).toMatchObject({
      gatewayCalls: 0,
      modelLatencySeconds: 2,
    });
    expect(await main(['stats'])).toBe(0);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining('No calls yet'));
    for (const args of [
      ['setup'],
      ['setup', 'bad'],
      ['setup', 'codex', 'extra'],
      ['setup', 'codex', '--scope', 'bad'],
      ['stats', '--days', '0'],
      ['unknown'],
      ['serv', '--config', join(state, 'missing.json')],
    ])
      expect(await main(args)).toBe(1);
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'config.json'), '{"servers":{"bad":{}}}');
    expect(await main(['serv'])).toBe(1);
    expect(error).toHaveBeenLastCalledWith('mcp-to-codemode: Invalid gateway configuration');
  } finally {
    log.mockRestore();
    error.mockRestore();
    vi.unstubAllEnvs();
  }
});
it('runs a full server lifetime and gracefully disconnects', async () => {
  const gateway = new Gateway(ConfigSchema.parse({}), new Stats(join(temporary(), 'stats.sqlite')));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const serving = serve(gateway, st);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(ct);
  expect((await client.listTools()).tools).toHaveLength(5);
  await client.close();
  await serving;
  const stats = new Stats(join(temporary(), 'stats.sqlite'));
  const event = invocation('call_tool', {});
  event.upstream.push({
    server: 'a',
    elapsedMs: 1000,
    requestBytes: 10,
    responseBytes: 20,
    success: true,
  });
  stats.record(event, {}, true);
  expect(formatStats(stats.report())).toContain('100.0%');
  expect(formatStats(stats.report())).toContain('a: 1 calls, 1.00s');
});
it('formats all savings fields in terminal output', () => {
  const stats = new Stats(join(temporary(), 'stats.sqlite'));
  const report = {
    ...stats.report(),
    directToolCalls: 12,
    codeModeExecutions: 2,
    codeModeToolCalls: 103,
    averageCallsPerExecution: 51.5,
    largestCodeModeExecution: 100,
    roundTripsSaved: 101,
    estimatedTokensSaved: 42750,
    averageTokensPerRoundTrip: 450,
    estimatedSecondsSaved: 152.5,
    averageRoundTripSeconds: 1.65,
    successRate: 1,
    servers: { fixture: { count: 10, elapsed: 2, bytes: 80, successes: 7 } },
  };
  expect(formatStats(report)).toBe(
    [
      'MCP-to-CodeMode statistics',
      '',
      'Direct tool calls                        12',
      'CodeMode executions                       2',
      'Tool calls executed via CodeMode        103',
      'Average calls per execution            51.5',
      'Largest CodeMode execution              100',
      '',
      'Estimated round trips saved             101',
      'Estimated tokens saved               42,750  (~450 tokens per tool round trip)',
      'Estimated time saved                152.50s  (~1.65s per tool round trip)',
      'Success rate                         100.0%',
      '',
      'Estimates assume serial direct calls and 1.5s model latency per call.',
      '  fixture: 10 calls, 2.00s',
    ].join('\n'),
  );
});
it('renders the complete help menu and reports CLI errors', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {}),
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const argv = process.argv;
  try {
    process.argv = ['node', 'cli', '--help'];
    expect(await main()).toBe(0);
    expect(log).toHaveBeenLastCalledWith(
      `mcp-to-codemode ${version}\n\nUsage:\n  mcp-to-codemode serv [--config FILE] [--profile NAME]\n  mcp-to-codemode config [--config FILE]\n  mcp-to-codemode setup codex|kiro [--scope user|project|all] [--project PATH] [--dry-run] [--undo]\n  mcp-to-codemode stats [--json] [--days DAYS] [--model-latency SECONDS] [--profile NAME]\n  mcp-to-codemode completion zsh\n`,
    );
    expect(await main(['unrecognized'])).toBe(1);
    expect(error).toHaveBeenLastCalledWith('mcp-to-codemode: Unknown command: unrecognized');
    expect(await main(['setup', 'codex', '--scope', 'invalid'])).toBe(1);
    expect(error).toHaveBeenLastCalledWith('mcp-to-codemode: Invalid scope');
    expect(await main(['setup', 'invalid'])).toBe(1);
    expect(error).toHaveBeenLastCalledWith('mcp-to-codemode: Expected setup codex or setup kiro');
  } finally {
    process.argv = argv;
    log.mockRestore();
    error.mockRestore();
  }
});
it('removes signal handlers when the stdio gateway closes', async () => {
  const gateway = new Gateway(ConfigSchema.parse({}), new Stats(join(temporary(), 'stats.sqlite')));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const once = vi.spyOn(process, 'once'),
    off = vi.spyOn(process, 'off');
  const serving = serve(gateway, st);
  const client = new Client({ name: 'test', version: '1' });
  try {
    await client.connect(ct);
    const sigint = once.mock.calls.find((args) => args[0] === 'SIGINT')?.[1],
      sigterm = once.mock.calls.find((args) => args[0] === 'SIGTERM')?.[1];
    expect(sigint).toBeTypeOf('function');
    expect(sigterm).toBe(sigint);
    sigint?.();
    await serving;
    expect(off).toHaveBeenCalledWith('SIGINT', sigint);
    expect(off).toHaveBeenCalledWith('SIGTERM', sigterm);
  } finally {
    await client.close();
    once.mockRestore();
    off.mockRestore();
  }
});

it('generates zsh completion and rejects invalid shell arguments', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {}),
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await main(['completion', 'zsh'])).toBe(0);
    const script = log.mock.calls.at(-1)?.[0];
    expect(script).toContain('#compdef mcp-to-codemode');
    for (const fragment of [
      'serv:',
      'config:',
      'setup:',
      'stats:',
      'completion:',
      '--profile',
      '--config',
      '--scope',
      '--project',
      '--days',
      '--model-latency',
      '--dry-run',
      '--undo',
      '--json',
      'codex kiro',
      'user project all',
      '(zsh)',
      '_files',
      '_directories',
    ])
      expect(script).toContain(fragment);
    for (const args of [['completion'], ['completion', 'bash'], ['completion', 'zsh', 'extra']])
      expect(await main(args)).toBe(1);
    expect(error).toHaveBeenLastCalledWith('mcp-to-codemode: Expected completion zsh');
    expect(await main(['config', '--unknown'])).toBe(1);
    expect(await main(['config', '--config', 'missing.json'])).toBe(1);
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
});
