import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { invocation, payloadBytes, Stats } from '../src/stats.ts';
import { temporary } from './helpers.ts';

it('measures observed payloads and direct serial baseline without storing content', () => {
  const path = join(temporary(), 'stats.sqlite'),
    stats = new Stats(path, 'profile-a');
  expect(stats.report()).toMatchObject({
    gatewayCalls: 0,
    upstreamCalls: 0,
    successRate: null,
    estimatedTokensSaved: 0,
  });
  const event = invocation('codemode', { code: 'private input' });
  event.upstream.push(
    { server: 'a', elapsedMs: 1000, requestBytes: 400, responseBytes: 8000, success: true },
    { server: 'b', elapsedMs: 2000, requestBytes: 100, responseBytes: 600, success: false },
  );
  stats.record(event, { result: 'private output' }, true);
  const report = stats.report(undefined, 2, 'profile-a');
  expect(report).toMatchObject({
    gatewayCalls: 1,
    upstreamCalls: 2,
    roundTripsSaved: 1,
    directPayloadBytes: 9100,
    estimatedDirectTokens: 2275,
    successRate: 1,
    methods: { codemode: 1 },
  });
  expect(report.estimatedSecondsSaved).toBeGreaterThan(4.5);
  expect(report.estimatedTokensSaved).toBe(
    2275 - Math.ceil((event.requestBytes + payloadBytes({ result: 'private output' })) / 4),
  );
  expect(report.servers.b.successes).toBe(0);
  expect(stats.report(1, 1, 'other').gatewayCalls).toBe(0);
  expect(readFileSync(path).includes('private input')).toBe(false);
  expect(readFileSync(path).includes('private output')).toBe(false);
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  stats.record(invocation('search_tools', {}), { large: 'x'.repeat(100) }, false);
  expect(stats.report().successRate).toBe(0.5);
  expect(() => stats.report(0)).toThrow();
  expect(() => stats.report(undefined, -1)).toThrow();
  expect(() => stats.report(Infinity)).toThrow();
});

it('reports exact signed savings and method breakdown', async () => {
  const { vi } = await import('vitest');
  const now = vi.spyOn(performance, 'now');
  now.mockReturnValue(1000);
  const stats = new Stats(join(temporary(), 'stats.sqlite'), 'manual');
  try {
    const event = invocation('call_tool', {});
    event.upstream.push({
      server: 's',
      elapsedMs: 500,
      requestBytes: 4,
      responseBytes: 8,
      success: true,
    });
    now.mockReturnValue(2000);
    stats.record(event, {}, true);
    expect(stats.report(undefined, 2)).toEqual({
      gatewayCalls: 1,
      directToolCalls: 1,
      codeModeExecutions: 0,
      codeModeToolCalls: 0,
      averageCallsPerExecution: 0,
      largestCodeModeExecution: 0,
      averageTokensPerRoundTrip: 3,
      averageRoundTripSeconds: 2.5,
      upstreamCalls: 1,
      roundTripsSaved: 0,
      gatewayPayloadBytes: 4,
      directPayloadBytes: 12,
      estimatedGatewayTokens: 1,
      estimatedDirectTokens: 3,
      estimatedTokensSaved: 2,
      gatewaySeconds: 1,
      directSerialSeconds: 0.5,
      estimatedSecondsSaved: -0.5,
      modelLatencySeconds: 2,
      successRate: 1,
      methods: { call_tool: 1 },
      servers: { s: { count: 1, elapsed: 0.5, bytes: 12, successes: 1 } },
    });
    now.mockReturnValue(3000);
    const second = invocation('search_tools', { query: 'x' });
    now.mockReturnValue(4000);
    stats.record(second, { result: 'x'.repeat(100) }, false);
    expect(stats.report().roundTripsSaved).toBe(-1);
    expect(stats.report().estimatedTokensSaved).toBeLessThan(0);
    expect(payloadBytes(undefined)).toBe(4);
    expect(payloadBytes('é')).toBe(4);
  } finally {
    now.mockRestore();
  }
});
it('rolls back failed metric transactions and closes database handles', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { vi } = await import('vitest');
  const path = join(temporary(), 'stats.sqlite'),
    stats = new Stats(path),
    close = vi.spyOn(DatabaseSync.prototype, 'close');
  stats.report();
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TRIGGER reject_metric BEFORE INSERT ON upstream BEGIN SELECT RAISE(ABORT,'reject fixture'); END",
  );
  db.close();
  const event = invocation('test', {});
  event.upstream.push({
    server: 's',
    elapsedMs: 1,
    requestBytes: 1,
    responseBytes: 1,
    success: true,
  });
  expect(() => stats.record(event, {}, true)).toThrow('reject fixture');
  expect(stats.report()).toMatchObject({ gatewayCalls: 0, upstreamCalls: 0 });
  expect(close).toHaveBeenCalledTimes(4);
  close.mockRestore();
  expect(() => stats.report(undefined, NaN)).toThrow(
    'Latency must be nonnegative and days must be positive',
  );
  expect(stats.report(undefined, 0).modelLatencySeconds).toBe(0);
});
it('applies the time range to both counters and upstream breakdowns', async () => {
  const { vi } = await import('vitest');
  const clock = vi.spyOn(Date, 'now');
  const base = 1_800_000_000_000;
  const stats = new Stats(join(temporary(), 'stats.sqlite'));
  try {
    clock.mockReturnValue(base - 2 * 86400000);
    const old = invocation('codemode', {});
    old.upstream.push({
      server: 'old',
      elapsedMs: 1,
      requestBytes: 1,
      responseBytes: 1,
      success: true,
    });
    stats.record(old, {}, true);
    clock.mockReturnValue(base);
    const recent = invocation('call_tool', {});
    recent.upstream.push({
      server: 'recent',
      elapsedMs: 2,
      requestBytes: 2,
      responseBytes: 2,
      success: true,
    });
    stats.record(recent, {}, true);
    expect(stats.report(1)).toMatchObject({
      gatewayCalls: 1,
      upstreamCalls: 1,
      methods: { call_tool: 1 },
      servers: { recent: { count: 1 } },
    });
    expect(Object.keys(stats.report(1).servers)).toEqual(['recent']);
    expect(stats.report(3).gatewayCalls).toBe(2);
  } finally {
    clock.mockRestore();
  }
});

it('derives execution sizes and observed averages across historical profiles and dates', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const path = join(temporary(), 'stats.sqlite');
  const stats = new Stats(path);
  stats.report();
  const db = new DatabaseSync(path);
  const now = Date.now();
  const gateway = db.prepare('INSERT INTO gateway VALUES(?,?,?,?,?,?,?)');
  const upstream = db.prepare('INSERT INTO upstream VALUES(?,?,?,?,?)');
  gateway.run(1, now, 'a', 'codemode', 1, 8, 1);
  gateway.run(2, now, 'a', 'codemode', 2, 8, 1);
  gateway.run(3, now, 'a', 'codemode', 1, 4, 0);
  gateway.run(4, now, 'a', 'call_tool', 1, 4, 1);
  gateway.run(5, now, 'a', 'search_tools', 1, 4, 1);
  gateway.run(6, now - 2 * 86400000, 'a', 'codemode', 1, 4, 1);
  gateway.run(7, now, 'b', 'codemode', 1, 4, 1);
  for (const id of [1, 1, 1, 2, 4, 6, 7]) upstream.run(id, 's', 0.5, 1800, 1);
  db.close();
  expect(stats.report(1, 1.15, 'a')).toMatchObject({
    directToolCalls: 1,
    codeModeExecutions: 3,
    codeModeToolCalls: 4,
    averageCallsPerExecution: 4 / 3,
    largestCodeModeExecution: 3,
    averageTokensPerRoundTrip: 450,
    averageRoundTripSeconds: 1.65,
    roundTripsSaved: 0,
    successRate: 0.8,
  });
  expect(stats.report(undefined, 0, 'a')).toMatchObject({
    codeModeExecutions: 4,
    codeModeToolCalls: 5,
    averageRoundTripSeconds: 0.5,
  });
  expect(stats.report(1, 0, 'b')).toMatchObject({
    directToolCalls: 0,
    codeModeExecutions: 1,
    codeModeToolCalls: 1,
    averageCallsPerExecution: 1,
    largestCodeModeExecution: 1,
  });
  expect(stats.report(1, 2, 'missing')).toMatchObject({
    directToolCalls: 0,
    codeModeExecutions: 0,
    codeModeToolCalls: 0,
    averageCallsPerExecution: 0,
    largestCodeModeExecution: 0,
    averageTokensPerRoundTrip: 0,
    averageRoundTripSeconds: 0,
  });
});
