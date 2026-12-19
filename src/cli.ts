#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { Transport } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { ZodError } from 'zod';
import { zshCompletion } from './completion.ts';
import { loadConfig, stateDirectory } from './config.ts';
import { configure } from './config-menu.ts';
import { Gateway } from './gateway.ts';
import { defaultConfigPath, type Harness, harnesses, type Scope, setup } from './setup.ts';
import { Stats } from './stats.ts';
import { paint } from './terminal.ts';
import { version } from './version.ts';

const help = `mcp-to-codemode ${version}

Usage:
  mcp-to-codemode serv [--config FILE] [--profile NAME]
  mcp-to-codemode config [--config FILE]
  mcp-to-codemode setup ${harnesses.join('|')} [--scope user|project|all] [--project PATH] [--dry-run] [--undo]
  mcp-to-codemode stats [--json] [--days DAYS] [--model-latency SECONDS] [--profile NAME]
  mcp-to-codemode completion zsh
`;
export function formatStats(report: ReturnType<Stats['report']>): string {
  const number = (value: number) => value.toLocaleString('en-US', { maximumFractionDigits: 2 });
  const row = (label: string, value: string) => `${label.padEnd(34)} ${value.padStart(8)}`;
  const savings = (value: string) => paint(['bold', 'green'], value);
  return [
    paint('bold', 'MCP-to-CodeMode statistics'),
    '',
    row('Direct tool calls', number(report.directToolCalls)),
    row('CodeMode executions', number(report.codeModeExecutions)),
    row('Tool calls executed via CodeMode', number(report.codeModeToolCalls)),
    row('Average calls per execution', number(report.averageCallsPerExecution)),
    row('Largest CodeMode execution', number(report.largestCodeModeExecution)),
    '',
    savings(row('Estimated round trips saved', number(report.roundTripsSaved))),
    `${savings(row('Estimated tokens saved', number(report.estimatedTokensSaved)))}  ${paint('gray', `(~${number(report.averageTokensPerRoundTrip)} tokens per tool round trip)`)}`,
    `${savings(row('Estimated time saved', `${report.estimatedSecondsSaved.toFixed(2)}s`))}  ${paint('gray', `(~${report.averageRoundTripSeconds.toFixed(2)}s per tool round trip)`)}`,
    row(
      'Success rate',
      report.successRate === null ? 'No calls yet' : `${(report.successRate * 100).toFixed(1)}%`,
    ),
    '',
    `Estimates assume serial direct calls and ${report.modelLatencySeconds}s model latency per call.`,
    ...Object.entries(report.servers).map(
      ([name, value]) => `  ${name}: ${value.count} calls, ${value.elapsed.toFixed(2)}s`,
    ),
  ].join('\n');
}

export async function serve(gateway: Gateway, transport: Transport): Promise<void> {
  const server = gateway.server();
  const close = () => {
    void server.close();
  };
  try {
    await gateway.initialize();
    const closed = new Promise<void>((resolve) => {
      server.server.onclose = resolve;
    });
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    await server.connect(transport);
    await closed;
  } finally {
    process.off('SIGINT', close);
    process.off('SIGTERM', close);
    await gateway.close();
  }
}
export async function main(argv = process.argv.slice(2)): Promise<number> {
  const [command, ...args] = argv,
    state = stateDirectory();
  try {
    if (!command || command === '--help' || command === '-h') {
      console.log(help);
      return 0;
    }
    if (command === '--version') {
      console.log(version);
      return 0;
    }
    if (command === 'completion') {
      if (args.length !== 1 || args[0] !== 'zsh') throw new Error('Expected completion zsh');
      console.log(zshCompletion);
      return 0;
    }
    if (command === 'config') {
      const { values } = parseArgs({ args, options: { config: { type: 'string' } } });
      await configure(values.config ?? defaultConfigPath(state));
      return 0;
    }
    if (command === 'serv') {
      const { values } = parseArgs({
        args,
        options: { config: { type: 'string' }, profile: { type: 'string' } },
      });
      const gateway = new Gateway(
        loadConfig(values.config ?? join(state, 'config.json')),
        new Stats(join(state, 'stats.sqlite'), values.profile),
      );
      await serve(gateway, new StdioServerTransport());
      return 0;
    }
    if (command === 'setup') {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
          scope: { type: 'string', default: 'all' },
          project: { type: 'string', default: process.cwd() },
          'dry-run': { type: 'boolean' },
          undo: { type: 'boolean' },
        },
      });
      const [harness] = positionals;
      if (positionals.length !== 1 || !harnesses.includes(harness as Harness))
        throw new Error(`Expected setup ${harnesses.join('|')}`);
      if (!['user', 'project', 'all'].includes(values.scope)) throw new Error('Invalid scope');
      console.log(
        JSON.stringify(
          setup({
            harness: harness as Harness,
            state,
            project: values.project,
            scope: values.scope as Scope,
            dryRun: values['dry-run'],
            undo: values.undo,
          }),
          null,
          2,
        ),
      );
      return 0;
    }
    if (command === 'stats') {
      const { values } = parseArgs({
        args,
        options: {
          json: { type: 'boolean' },
          days: { type: 'string' },
          'model-latency': { type: 'string', default: '1.5' },
          profile: { type: 'string' },
        },
      });
      const report = new Stats(join(state, 'stats.sqlite')).report(
        values.days === undefined ? undefined : Number(values.days),
        Number(values['model-latency']),
        values.profile,
      );
      console.log(values.json ? JSON.stringify(report, null, 2) : formatStats(report));
      return 0;
    }
    throw new Error(`Unknown command: ${command}`);
  } catch (error) {
    console.error(
      `mcp-to-codemode: ${error instanceof ZodError ? 'Invalid gateway configuration' : error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}
if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url)
  process.exitCode = await main();
