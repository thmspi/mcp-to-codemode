/** Exercise the three actual upstream wire transports against local MCP fixtures. */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ConfigSchema } from '../dist/config.js';
import { Gateway } from '../dist/gateway.js';
import { GATEWAY, harnesses, harnessPaths, setup } from '../dist/setup.js';
import { entriesFor, object, parseDocument, serialize } from '../dist/setup-adapters.js';
import { invocation, Stats } from '../dist/stats.js';

let stream: ServerResponse | undefined;
const received: { method: string; authorization?: string }[] = [];
const http = createServer(async (req, res) => {
  received.push({ method: req.method ?? '', authorization: req.headers.authorization });
  if (req.headers.authorization !== 'Bearer fixture-token') {
    res.writeHead(401).end();
    return;
  }
  if (req.method === 'GET' && req.url === '/sse') {
    stream = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('event: endpoint\ndata: /message\n\n');
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const message = JSON.parse(Buffer.concat(chunks).toString());
  if (message.id === undefined) {
    res.writeHead(202).end();
    return;
  }
  const base = { jsonrpc: '2.0', id: message.id };
  const response =
    message.method === 'initialize'
      ? {
          ...base,
          result: {
            protocolVersion: '2025-11-25',
            serverInfo: { name: 'fixture', version: '1' },
            capabilities: { tools: {} },
          },
        }
      : message.method === 'tools/list'
        ? {
            ...base,
            result: {
              tools: [
                {
                  name: 'echo',
                  description: 'Echo fixture input',
                  inputSchema: {
                    type: 'object',
                    properties: { value: { type: 'string' } },
                    required: ['value'],
                  },
                },
              ],
            },
          }
        : message.method === 'tools/call'
          ? {
              ...base,
              result: {
                content: [{ type: 'text', text: message.params.arguments.value }],
                structuredContent: { value: message.params.arguments.value },
              },
            }
          : { ...base, error: { code: -32601, message: 'Method not found' } };
  if (req.url === '/message') {
    res.writeHead(202).end();
    stream?.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
  } else res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
});
http.listen(0, '127.0.0.1');
await once(http, 'listening');
const address = http.address();
if (!address || typeof address === 'string') throw new Error('Missing fixture address');
const url = `http://127.0.0.1:${address.port}`;
const directory = mkdtempSync(join(tmpdir(), 'm2c transport space-'));
const fixture = fileURLToPath(new URL('../tests/fixture-server.ts', import.meta.url));
// The SDK's stdio transport uses cross-spawn, which handles npm-style .cmd shims.
const shim = join(directory, 'fixture server.cmd');
if (process.platform === 'win32') writeFileSync(shim, `@echo off\r\n"${process.execPath}" %*\r\n`);
process.env.M2C_FIXTURE_COMMAND = process.platform === 'win32' ? shim : process.execPath;
process.env.M2C_FIXTURE_PATH = fixture;
const config = ConfigSchema.parse({
  servers: {
    stdio: {
      command: `\${M2C_FIXTURE_COMMAND}`,
      args: ['--experimental-strip-types', `\${M2C_FIXTURE_PATH}`, 'argument with spaces'],
      cwd: directory,
      expandConnection: true,
      env: { M2C_TEST_TOKEN: 'value with spaces' },
    },
    http: {
      transport: 'http',
      url: `${url}/mcp`,
      headers: { Authorization: 'Bearer fixture-token' },
    },
    sse: {
      transport: 'sse',
      url: `${url}/sse`,
      headers: { Authorization: 'Bearer fixture-token' },
    },
  },
});
const gateway = new Gateway(config, new Stats(join(directory, 'stats.sqlite')));
try {
  const list = await gateway.listServers(true);
  assert.deepEqual(
    list.servers.map((server) => server.status),
    ['connected', 'connected', 'connected'],
  );
  for (const name of ['http', 'sse', 'stdio']) {
    const result = await gateway.dispatch(
      name,
      'echo',
      { value: name },
      invocation('transport-check', {}),
    );
    assert.deepEqual(result.structuredContent, { value: name });
  }
  assert(received.every((req) => req.authorization === 'Bearer fixture-token'));
  const configPath = join(directory, 'config.json');
  writeFileSync(configPath, JSON.stringify({ servers: { stdio: config.servers.stdio } }));
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const client = new Client({ name: 'smoke', version: '1' });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, 'serv', '--config', configPath],
        env: {
          MCP_TO_CODEMODE_HOME: directory,
          M2C_FIXTURE_COMMAND: process.env.M2C_FIXTURE_COMMAND,
          M2C_FIXTURE_PATH: fixture,
        },
      }),
    );
    const result = await client.callTool({
      name: 'codemode',
      arguments: {
        code: 'const result = await codemode.stdio.echo({value:"test"}); return result.structuredContent.value;',
      },
    });
    assert.deepEqual(result.structuredContent, { result: 'test' });
  } finally {
    await client.close();
  }
  // Launch every agent's generated registration with its real stdio arguments.
  // Project configurations exercise inherited user servers through the same gateway.
  for (const harness of harnesses) {
    const root = join(directory, harness);
    const options = {
      harness,
      home: join(root, 'user home'),
      project: join(root, 'project space'),
      state: join(root, 'app state'),
      env: {},
    };
    const [userPath, projectPath] = harnessPaths(
      harness,
      options.project,
      options.home,
      options.env,
    );
    const original = new Map<string, string>();
    const writeNative = (path: string, name: string) => {
      const data = {};
      entriesFor(harness, data)[name] = {
        command: process.env.M2C_FIXTURE_COMMAND,
        args: ['--experimental-strip-types', fixture, 'argument with spaces'],
        env: { M2C_TEST_TOKEN: 'value with spaces' },
      };
      const bytes = serialize(harness, data);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
      original.set(path, bytes);
    };
    writeNative(userPath, 'inherited');
    if (projectPath !== userPath) writeNative(projectPath, 'workspace');
    const report = setup(options);
    assert.equal(report.action, 'migrated');
    const path = projectPath === userPath ? userPath : projectPath;
    const entry = object(entriesFor(harness, parseDocument(harness, readFileSync(path)))[GATEWAY]);
    const migrated = new Client({ name: 'migration-smoke', version: '1' });
    try {
      await migrated.connect(
        new StdioClientTransport({
          command: entry.command as string,
          args: entry.args as string[],
          env: entry.env as Record<string, string>,
        }),
      );
      for (const name of projectPath === userPath ? ['inherited'] : ['inherited', 'workspace']) {
        const result = await migrated.callTool({
          name: 'call_tool',
          arguments: { server: name, tool: 'echo', arguments: { value: harness } },
        });
        assert.deepEqual(result.structuredContent, { value: harness }, `${harness}: ${name}`);
      }
    } finally {
      await migrated.close();
    }
    assert.equal(setup({ ...options, undo: true }).action, 'undone');
    for (const [file, bytes] of original) assert.equal(readFileSync(file, 'utf8'), bytes);
    console.log(`Verified ${harness} migration and gateway registration.`);
  }
  console.log('Stdio, Streamable HTTP, SSE and the packaged CLI passed.');
} finally {
  await gateway.close();
  stream?.end();
  http.closeAllConnections();
  await new Promise<void>((resolve) => http.close(() => resolve()));
  rmSync(directory, { recursive: true, force: true });
}
