import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ConfigSchema } from '../dist/config.js';
import { Gateway } from '../dist/gateway.js';
import { payloadBytes, Stats } from '../dist/stats.js';

const N = 20;
function fixture() {
  const server = new McpServer({ name: 'benchmark', version: '1' });
  server.registerTool('record', { inputSchema: z.object({ id: z.number() }) }, ({ id }) => {
    const value = { id, body: 'x'.repeat(2048) };
    return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
  });
  return server;
}
const directory = mkdtempSync(join(tmpdir(), 'm2c-benchmark-'));
const directServer = fixture(),
  upstream = fixture();
const [directTransport, directPeer] = InMemoryTransport.createLinkedPair(),
  [upstreamTransport, upstreamPeer] = InMemoryTransport.createLinkedPair();
const direct = new Client({ name: 'direct', version: '1' }),
  agent = new Client({ name: 'agent', version: '1' });
const stats = new Stats(join(directory, 'stats.sqlite'));
const gateway = new Gateway(
  ConfigSchema.parse({ servers: { demo: { command: 'fixture' } } }),
  stats,
  undefined,
  () => upstreamTransport,
);
const api = gateway.server(),
  [agentTransport, agentPeer] = InMemoryTransport.createLinkedPair();
try {
  await directServer.connect(directPeer);
  await direct.connect(directTransport);
  await direct.listTools();
  let directBytes = 0;
  const directIds = [];
  const directStart = performance.now();
  for (let id = 0; id < N; id++) {
    const request = { name: 'record', arguments: { id } };
    const response = await direct.callTool(request);
    directBytes += payloadBytes(request) + payloadBytes(response);
    directIds.push(response.structuredContent?.id);
  }
  const directMs = performance.now() - directStart;
  await upstream.connect(upstreamPeer);
  await api.connect(agentPeer);
  await agent.connect(agentTransport);
  await agent.callTool({
    name: 'search_tools',
    arguments: { query: 'record', includeSchema: true },
  });
  const response = await agent.callTool({
    name: 'codemode',
    arguments: {
      code: `const ids:number[]=[]; for(let id=0;id<${N};id++){const r=await codemode.demo.record({id}); ids.push(r.structuredContent.id);} return ids;`,
    },
  });
  assert.deepEqual(response.structuredContent?.result, directIds);
  console.log(
    JSON.stringify(
      { directMeasuredMs: directMs, directPayloadBytes: directBytes, ...stats.report() },
      null,
      2,
    ),
  );
} finally {
  await agent.close();
  await api.close();
  await gateway.close();
  await upstream.close();
  await direct.close();
  await directServer.close();
  rmSync(directory, { recursive: true, force: true });
}
