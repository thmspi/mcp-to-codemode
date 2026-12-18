import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { expect, it, vi } from 'vitest';
import { formatStats, main, serve } from '../src/cli.ts';
import { ConfigSchema } from '../src/config.ts';
import { Gateway } from '../src/gateway.ts';
import { invocation, Stats } from '../src/stats.ts';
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
    expect(log).toHaveBeenLastCalledWith('0.1.0');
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
  expect(
    formatStats({
      gatewayCalls: 1,
      upstreamCalls: 10,
      roundTripsSaved: 9,
      gatewayPayloadBytes: 16,
      directPayloadBytes: 80,
      estimatedGatewayTokens: 4,
      estimatedDirectTokens: 20,
      estimatedTokensSaved: 16,
      gatewaySeconds: 1,
      directSerialSeconds: 2,
      estimatedSecondsSaved: 14.5,
      modelLatencySeconds: 1.5,
      successRate: 0.75,
      methods: { codemode: 1 },
      servers: { fixture: { count: 10, elapsed: 2, bytes: 80, successes: 7 } },
    }),
  ).toBe(
    `MCP-to-CodeMode statistics\n\nGateway calls                 1\nUpstream tool calls           10\nEstimated round trips saved   9\nEstimated tokens saved        16\nEstimated seconds saved       14.50\nSuccess rate                  75.0%\n\nEstimates assume serial direct calls and 1.5s model latency per call.\n  fixture: 10 calls, 2.00s`,
  );
});
