import { chmodSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import type { DatabaseSync as Database } from 'node:sqlite';
import { privateDirectory } from './config.ts';

// Node 22 emits this warning synchronously when SQLite is first loaded.
// Suppress only that warning and restore the original emitter immediately.
function loadSqlite(): typeof import('node:sqlite') {
  const emitWarning = process.emitWarning;
  process.emitWarning = (warning, ...args: unknown[]) => {
    if (
      warning !== 'SQLite is an experimental feature and might change at any time' ||
      args[0] !== 'ExperimentalWarning'
    ) {
      Reflect.apply(emitWarning, process, [warning, ...args]);
    }
  };
  try {
    return createRequire(import.meta.url)('node:sqlite');
  } finally {
    process.emitWarning = emitWarning;
  }
}
const { DatabaseSync } = loadSqlite();

export const payloadBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? 'null');
export interface UpstreamMetric {
  server: string;
  elapsedMs: number;
  requestBytes: number;
  responseBytes: number;
  success: boolean;
}
export interface Invocation {
  method: string;
  requestBytes: number;
  started: number;
  upstream: UpstreamMetric[];
}
export function invocation(method: string, args: unknown): Invocation {
  return { method, requestBytes: payloadBytes(args), started: performance.now(), upstream: [] };
}
interface Aggregate {
  count: number;
  elapsed: number;
  bytes: number;
  successes: number;
}
interface ServerAggregate extends Aggregate {
  server: string;
}
export class Stats {
  constructor(
    readonly path: string,
    readonly profile = 'manual',
  ) {}
  private withDb<T>(use: (db: Database) => T): T {
    privateDirectory(dirname(this.path));
    const db = new DatabaseSync(this.path);
    try {
      if (process.platform !== 'win32') chmodSync(this.path, 0o600);
      db.exec(`PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS gateway(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, profile TEXT NOT NULL, method TEXT NOT NULL, elapsed REAL NOT NULL, bytes INTEGER NOT NULL, success INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS upstream(gateway_id INTEGER NOT NULL REFERENCES gateway(id), server TEXT NOT NULL, elapsed REAL NOT NULL, bytes INTEGER NOT NULL, success INTEGER NOT NULL);`);
      return use(db);
    } finally {
      db.close();
    }
  }
  record(event: Invocation, response: unknown, success: boolean): void {
    this.withDb((db) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = db
          .prepare(
            'INSERT INTO gateway(ts,profile,method,elapsed,bytes,success) VALUES(?,?,?,?,?,?)',
          )
          .run(
            Date.now(),
            this.profile,
            event.method,
            (performance.now() - event.started) / 1000,
            event.requestBytes + payloadBytes(response),
            Number(success),
          );
        const insert = db.prepare('INSERT INTO upstream VALUES(?,?,?,?,?)');
        for (const call of event.upstream)
          insert.run(
            result.lastInsertRowid,
            call.server,
            call.elapsedMs / 1000,
            call.requestBytes + call.responseBytes,
            Number(call.success),
          );
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    });
  }
  report(days?: number, latency = 1.5, profile?: string) {
    if (
      !Number.isFinite(latency) ||
      latency < 0 ||
      (days !== undefined && (!Number.isFinite(days) || days <= 0))
    )
      throw new Error('Latency must be nonnegative and days must be positive');
    const cutoff = days === undefined ? 0 : Date.now() - days * 86_400_000;
    const filter = profile ?? null;
    return this.withDb((db) => {
      const gateway = db
        .prepare(
          'SELECT COUNT(*) count, COALESCE(SUM(elapsed),0) elapsed, COALESCE(SUM(bytes),0) bytes, COALESCE(SUM(success),0) successes FROM gateway WHERE ts>=? AND (? IS NULL OR profile=?)',
        )
        .get(cutoff, filter, filter) as unknown as Aggregate;
      const servers = db
        .prepare(
          'SELECT server, COUNT(*) count, SUM(upstream.elapsed) elapsed, SUM(upstream.bytes) bytes, SUM(upstream.success) successes FROM upstream JOIN gateway ON gateway.id=upstream.gateway_id WHERE ts>=? AND (? IS NULL OR profile=?) GROUP BY server ORDER BY server',
        )
        .all(cutoff, filter, filter) as unknown as ServerAggregate[];
      const methods = db
        .prepare(
          'SELECT method,COUNT(*) count FROM gateway WHERE ts>=? AND (? IS NULL OR profile=?) GROUP BY method ORDER BY method',
        )
        .all(cutoff, filter, filter) as { method: string; count: number }[];
      const executionCounts = db
        .prepare(
          `SELECT COUNT(*) executions, COALESCE(SUM(tool_calls), 0) calls, COALESCE(MAX(tool_calls), 0) largest
           FROM (SELECT COUNT(upstream.gateway_id) tool_calls FROM gateway
             LEFT JOIN upstream ON gateway.id=upstream.gateway_id
             WHERE method='codemode' AND ts>=? AND (? IS NULL OR profile=?) GROUP BY gateway.id)`,
        )
        .get(cutoff, filter, filter) as { executions: number; calls: number; largest: number };
      const methodCounts = Object.fromEntries(methods.map((row) => [row.method, row.count]));
      const calls = servers.reduce((total, row) => total + row.count, 0);
      const seconds = servers.reduce((total, row) => total + row.elapsed, 0);
      const bytes = servers.reduce((total, row) => total + row.bytes, 0);
      const directTokens = Math.ceil(bytes / 4),
        gatewayTokens = Math.ceil(gateway.bytes / 4);
      return {
        gatewayCalls: gateway.count,
        directToolCalls: methodCounts.call_tool ?? 0,
        codeModeExecutions: executionCounts.executions,
        codeModeToolCalls: executionCounts.calls,
        averageCallsPerExecution: executionCounts.executions
          ? executionCounts.calls / executionCounts.executions
          : 0,
        largestCodeModeExecution: executionCounts.largest,
        averageTokensPerRoundTrip: calls ? bytes / 4 / calls : 0,
        averageRoundTripSeconds: calls ? seconds / calls + latency : 0,
        upstreamCalls: calls,
        roundTripsSaved: calls - gateway.count,
        gatewayPayloadBytes: gateway.bytes,
        directPayloadBytes: bytes,
        estimatedGatewayTokens: gatewayTokens,
        estimatedDirectTokens: directTokens,
        estimatedTokensSaved: directTokens - gatewayTokens,
        gatewaySeconds: gateway.elapsed,
        directSerialSeconds: seconds,
        estimatedSecondsSaved: seconds - gateway.elapsed + latency * (calls - gateway.count),
        modelLatencySeconds: latency,
        successRate: gateway.count ? gateway.successes / gateway.count : null,
        methods: methodCounts,
        servers: Object.fromEntries(servers.map(({ server, ...metrics }) => [server, metrics])),
      };
    });
  }
}
