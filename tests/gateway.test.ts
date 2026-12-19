import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ConfigSchema, ServerSchema } from '../src/config.ts';
import { runEngine } from '../src/engine.ts';
import { Connection, Gateway, transportFor } from '../src/gateway.ts';
import { invocation, payloadBytes, Stats } from '../src/stats.ts';
import { version } from '../src/version.ts';
import { temporary } from './helpers.ts';

function fixture() {
  const server = new McpServer({ name: 'fixture', version: '1.0.0' });
  server.registerTool(
    'multiply',
    {
      description: 'Multiply integers',
      inputSchema: z.object({ a: z.number(), b: z.number() }),
      outputSchema: z.object({ value: z.number() }),
    },
    ({ a, b }) => ({
      content: [{ type: 'text', text: String(a * b) }],
      structuredContent: { value: a * b },
    }),
  );
  server.registerTool('denied', { inputSchema: z.object({}) }, () => ({
    content: [{ type: 'text', text: 'not allowed' }],
  }));
  server.registerTool('image', { inputSchema: z.object({}) }, () => ({
    content: [{ type: 'image', data: 'YWJj', mimeType: 'image/png' }],
  }));
  return server;
}
it('exposes only five gateway tools, searches typed declarations and invokes via both paths', async () => {
  const one = fixture(),
    two = fixture();
  const [oneClient, oneServer] = InMemoryTransport.createLinkedPair();
  const [twoClient, twoServer] = InMemoryTransport.createLinkedPair();
  await one.connect(oneServer);
  await two.connect(twoServer);
  const stats = new Stats(join(temporary(), 'stats.sqlite'));
  const gateway = new Gateway(
    ConfigSchema.parse({
      servers: {
        one: { command: 'one', disabledTools: ['denied'], required: true },
        two: { command: 'two', parallel: true },
        offline: { command: 'offline' },
      },
    }),
    stats,
    runEngine,
    (config) => {
      if (config.command === 'one') return oneClient;
      if (config.command === 'two') return twoClient;
      throw new Error('offline');
    },
  );
  await gateway.initialize();
  const api = gateway.server(),
    [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await api.connect(serverTransport);
  const client = new Client({ name: 'agent', version: '1.0.0' });
  await client.connect(clientTransport);
  try {
    const names = (await client.listTools()).tools.map((tool) => tool.name).sort();
    expect(names).toEqual([
      'call_tool',
      'codemode',
      'get_tool_schema',
      'list_servers',
      'search_tools',
    ]);
    const search = await client.callTool({
      name: 'search_tools',
      arguments: { query: 'multiply', includeSchema: true },
    });
    expect(search.structuredContent).toMatchObject({ total: 2 });
    expect(search.structuredContent?.typescript).toContain('"multiply": (args:');
    const schema = await client.callTool({
      name: 'get_tool_schema',
      arguments: {
        tools: [
          { server: 'one', name: 'multiply' },
          { server: 'one', name: 'denied' },
        ],
        format: 'both',
      },
    });
    expect(schema.structuredContent?.missing).toEqual([{ server: 'one', name: 'denied' }]);
    expect(schema.structuredContent?.typescript).toContain('"value": number');
    const list = await client.callTool({ name: 'list_servers', arguments: {} });
    expect(list.structuredContent?.servers).toEqual([
      { server: 'offline', status: 'unavailable', toolCount: 0 },
      { server: 'one', status: 'connected', toolCount: 2 },
      { server: 'two', status: 'connected', toolCount: 3 },
    ]);
    const code = await client.callTool({
      name: 'codemode',
      arguments: {
        code: `const [a,b]=await Promise.all([codemode.one.multiply({a:2,b:3}),codemode.two.multiply({a:4,b:5})]); const result=await codemode.one.multiply({a:a.structuredContent.value+b.structuredContent.value,b:2}); return result.structuredContent.value;`,
      },
    });
    expect(code.structuredContent).toEqual({ result: 52 });
    const single = await client.callTool({
      name: 'call_tool',
      arguments: { server: 'one', tool: 'multiply', arguments: { a: 3, b: 5 } },
    });
    expect(single.structuredContent).toEqual({ value: 15 });
    const blocked = await client.callTool({
      name: 'call_tool',
      arguments: { server: 'one', tool: 'denied', arguments: {} },
    });
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0]).toMatchObject({ text: 'Tool is disabled by gateway configuration' });
    const invalid = await client.callTool({
      name: 'call_tool',
      arguments: { server: 'one', tool: 'multiply', arguments: { a: 'x', b: 2 } },
    });
    expect(invalid.isError).toBe(true);
    const native = await client.callTool({
      name: 'codemode',
      arguments: { code: 'return await codemode.one.image({});', output: 'mcp' },
    });
    expect(native.content[0]).toMatchObject({ type: 'image', data: 'YWJj' });
    await expect(
      client.callTool({ name: 'multiply', arguments: { a: 1, b: 2 } }),
    ).rejects.toThrow();
    expect(stats.report()).toMatchObject({
      upstreamCalls: 5,
      gatewayCalls: 8,
      methods: { call_tool: 3, codemode: 2, get_tool_schema: 1, list_servers: 1, search_tools: 1 },
    });
  } finally {
    await client.close();
    await api.close();
    await gateway.close();
    await one.close();
    await two.close();
  }
});
it('filters searches, errors and limits, and isolates unavailable servers', async () => {
  const stats = new Stats(join(temporary(), 'stats.sqlite'));
  const gateway = new Gateway(
    ConfigSchema.parse({
      servers: { x: { command: 'x', enabled: false }, bad: { command: 'bad', required: true } },
      limits: { maxCodeBytes: 20, maxOutputBytes: 150 },
    }),
    stats,
    runEngine,
    () => {
      throw new Error('failure');
    },
  );
  await expect(gateway.initialize()).rejects.toThrow('Required upstream');
  await expect(gateway.refresh('x')).rejects.toThrow('Unknown or disabled');
  await expect(gateway.searchTools('', undefined, 0)).rejects.toThrow('limit');
  expect(await gateway.searchTools('anything', 'bad')).toEqual({ tools: [], total: 0 });
  expect(await gateway.getToolSchema([{ server: 'bad', name: 'none' }], 'json')).toEqual({
    missing: [{ server: 'bad', name: 'none' }],
    tools: [],
  });
  await expect(gateway.getToolSchema([])).rejects.toThrow('Request between');
  const event = invocation('test', {});
  expect((await gateway.dispatch('x', 'y', {}, event)).isError).toBe(true);
  expect((await gateway.dispatch('bad', 'y', [], event)).isError).toBe(true);
  expect((await gateway.dispatch('bad', 'y', {}, event)).content[0]).toMatchObject({
    text: 'Upstream server is unavailable',
  });
  expect((await gateway.execute('x'.repeat(21), 'json', event)).isError).toBe(true);
  expect((await gateway.execute('return 1', 'mcp', event)).isError).toBe(true);
  expect(
    (
      await gateway.measured('bad', {}, async () => {
        throw new Error('custom error');
      })
    ).content[0],
  ).toMatchObject({ text: 'custom error' });
  expect(
    (
      await gateway.measured('big', {}, async () => ({
        content: [{ type: 'text', text: 'x'.repeat(500) }],
      }))
    ).content[0],
  ).toMatchObject({ text: 'Result exceeds configured output limit' });
  await gateway.close();
});
it('constructs each supported real transport', () => {
  expect(transportFor(ServerSchema.parse({ command: 'node' }), 1024).constructor.name).toBe(
    'StdioClientTransport',
  );
  expect(
    transportFor(ServerSchema.parse({ transport: 'http', url: 'https://example.com/mcp' }), 1024)
      .constructor.name,
  ).toBe('StreamableHTTPClientTransport');
  expect(
    transportFor(ServerSchema.parse({ transport: 'sse', url: 'https://example.com/sse' }), 1024)
      .constructor.name,
  ).toBe('SSEClientTransport');
});
it('refreshes dynamically and rejects a removed tool', async () => {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const upstream = fixture();
  await upstream.connect(st);
  const connection = new Connection(ServerSchema.parse({ command: 'x' }), 10000, 1024, () => ct);
  try {
    await connection.refresh();
    expect(connection.catalog.has('multiply')).toBe(true);
    upstream.registerTool('newtool', { inputSchema: z.object({}) }, () => ({
      content: [{ type: 'text', text: 'new' }],
    }));
    await connection.refresh(true);
    expect(connection.catalog.has('newtool')).toBe(true);
    const event = invocation('test', {});
    expect((await connection.call('unknown', {}, event, 'x', 1024)).isError).toBe(true);
    expect(event.upstream).toHaveLength(0);
  } finally {
    await connection.close();
    await upstream.close();
  }
});
it('uses one broker for TypeScript and one-off execution', async () => {
  const runner = vi.fn(async (_code, _limits, bridge) => ({
    result: await bridge('not-configured', 'foo', {}),
    logs: [],
  }));
  const gateway = new Gateway(
    ConfigSchema.parse({}),
    new Stats(join(temporary(), 'stats.sqlite')),
    runner,
  );
  expect(
    (await gateway.execute('return 1', 'json', invocation('test', {}))).structuredContent,
  ).toMatchObject({ result: { isError: true } });
  expect(runner).toHaveBeenCalledTimes(1);
});

it('bounds concurrency, results, errors and cancellation', async () => {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const upstream = fixture();
  upstream.registerTool('problem', { inputSchema: z.object({}) }, () => ({
    content: [{ type: 'text', text: 'failed' }],
    isError: true,
  }));
  await upstream.connect(st);
  const stats = new Stats(join(temporary(), 'stats.sqlite'));
  const gateway = new Gateway(
    ConfigSchema.parse({
      servers: { x: { command: 'x' } },
      limits: { parallelServers: 1, maxResultBytes: 256, maxCalls: 1 },
    }),
    stats,
    runEngine,
    () => ct,
  );
  const event = invocation('test', {});
  try {
    const [list, listing] = await Promise.all([
      gateway.listServers(true),
      gateway.searchTools('', 'x', 1, true, true),
    ]);
    expect(list.servers[0].toolCount).toBe(4);
    expect(listing.total).toBe(4);
    expect(listing.tools).toHaveLength(1);
    expect(await gateway.getToolSchema([{ server: 'x', name: 'multiply' }])).toMatchObject({
      missing: [],
      typescript: expect.stringContaining('multiply'),
    });
    expect(
      (await gateway.dispatch('x', 'multiply', { a: 3, b: 4, extra: 'x'.repeat(300) }, event))
        .content[0],
    ).toMatchObject({ text: 'Arguments exceed configured size limit' });
    for (const args of [null, 'x', []])
      expect((await gateway.dispatch('x', 'multiply', args, event)).isError).toBe(true);
    const controller = new AbortController();
    controller.abort();
    expect(
      (await gateway.dispatch('x', 'multiply', { a: 1, b: 2 }, event, controller.signal))
        .content[0],
    ).toMatchObject({ text: 'Execution cancelled' });
    expect((await gateway.dispatch('x', 'problem', {}, event)).isError).toBe(true);
    const connection = gateway.connections.get('x');
    if (!connection) throw new Error('Missing fixture');
    expect(
      (await connection.call('multiply', { a: 2, b: 5 }, event, 'x', 1)).content[0],
    ).toMatchObject({ text: 'Upstream result exceeds configured size limit' });
    expect(
      (
        await gateway.execute(
          'console.log("hello"); return 3;',
          'json',
          event,
          new AbortController().signal,
        )
      ).structuredContent,
    ).toEqual({ result: 3, logs: [['hello']] });
    const statsRecord = vi.spyOn(stats, 'record').mockImplementationOnce(() => {
      throw new Error('db failure');
    });
    expect(
      (
        await gateway.measured('x', {}, async () => {
          throw 'bad';
        })
      ).content[0],
    ).toMatchObject({ text: 'Gateway operation failed' });
    statsRecord.mockRestore();
    await upstream.close();
    expect(connection.status).toBe('unavailable');
  } finally {
    await gateway.close();
    await upstream.close();
  }
});
it('handles malicious reference schemas, upstream transport errors and cumulative budgets', async () => {
  const stats = new Stats(join(temporary(), 'stats.sqlite'));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const upstream = fixture();
  await upstream.connect(st);
  const gateway = new Gateway(
    ConfigSchema.parse({
      servers: { x: { command: 'x' } },
      limits: { memoryBytes: 50, maxCalls: 2, maxOutputBytes: 1024 },
    }),
    stats,
    async (_code, _limits, bridge) => ({
      result: [
        await bridge('x', 'multiply', { a: 1, b: 2 }),
        await bridge('x', 'multiply', { a: 1, b: 2 }),
        await bridge('x', 'multiply', { a: 1, b: 2 }),
      ],
      logs: [],
    }),
    () => ct,
  );
  try {
    const event = invocation('test', {});
    const response = await gateway.execute('return 0', 'json', event);
    expect(response.structuredContent?.result).toEqual([
      expect.objectContaining({
        isError: true,
        content: [{ type: 'text', text: 'Cumulative result limit exceeded' }],
      }),
      expect.objectContaining({
        isError: true,
        content: [{ type: 'text', text: 'Cumulative result limit exceeded' }],
      }),
      expect.objectContaining({
        isError: true,
        content: [{ type: 'text', text: 'Maximum upstream calls exceeded' }],
      }),
    ]);
    const connection = gateway.connections.get('x');
    if (!connection?.client) throw new Error('Missing fixture');
    connection.catalog.set('invalid', {
      name: 'invalid',
      inputSchema: { type: 'object', $ref: 'https://example.invalid/schema' },
    });
    expect((await connection.call('invalid', {}, event, 'x', 1024)).content[0]).toMatchObject({
      text: 'Unable to validate upstream input schema',
    });
    const mock = vi
      .spyOn(connection.client, 'callTool')
      .mockRejectedValueOnce(new Error('network'));
    expect(
      (await connection.call('multiply', { a: 1, b: 2 }, event, 'x', 1024)).content[0],
    ).toMatchObject({ text: 'Upstream call failed (Error); outcome may be unknown' });
    expect(mock).toHaveBeenCalledTimes(1);
    mock.mockRestore();
  } finally {
    await gateway.close();
    await upstream.close();
  }
});
it('publishes the stable MCP API contract', async () => {
  const gateway = new Gateway(ConfigSchema.parse({}), new Stats(join(temporary(), 'stats.sqlite')));
  const server = gateway.server(),
    [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(ct);
  try {
    const tools = (await client.listTools()).tools;
    expect(tools).toMatchSnapshot();
    expect(client.getServerVersion()).toEqual({ name: 'mcp-to-codemode', version });
    expect(client.getInstructions()).toContain(
      'Use codemode to chain TypeScript calls, or call_tool for exactly one upstream call.',
    );
  } finally {
    await client.close();
    await server.close();
    await gateway.close();
  }
});

it('enforces every dispatch input and execution output boundary', async () => {
  const stats = new Stats(join(temporary(), 'stats.sqlite'));
  const native = { content: [{ type: 'text' as const, text: 'ok' }], isError: false };
  const limits = ConfigSchema.parse({
    limits: { maxCodeBytes: 8, maxResultBytes: 2, maxOutputBytes: 150 },
  }).limits;
  const runner = vi.fn(async () => ({ result: 3, logs: [] }));
  const gateway = new Gateway(
    ConfigSchema.parse({ servers: { x: { command: 'x' } }, limits }),
    stats,
    runner,
  );
  const connection = gateway.connections.get('x');
  if (!connection) throw new Error('Missing fixture');
  const call = vi.spyOn(connection, 'call').mockResolvedValue(native);
  const event = invocation('test', {});
  for (const [server, tool, args] of [
    [42, 'y', {}],
    ['x', 42, {}],
    ['x', 'y', null],
    ['x', 'y', []],
    ['x', 'y', 'x'],
  ])
    expect(await gateway.dispatch(server as string, tool as string, args, event)).toEqual({
      content: [{ type: 'text', text: 'Tool call requires server, tool and arguments object' }],
      isError: true,
    });
  expect(await gateway.dispatch('no', 'y', {}, event)).toEqual({
    content: [{ type: 'text', text: 'Unknown or disabled server' }],
    isError: true,
  });
  expect(await gateway.dispatch('x', 'y', {}, event)).toEqual(native);
  expect(call).toHaveBeenLastCalledWith('y', {}, event, 'x', 2, undefined);
  expect(await gateway.dispatch('x', 'y', { a: 1 }, event)).toEqual({
    content: [{ type: 'text', text: 'Arguments exceed configured size limit' }],
    isError: true,
  });
  expect(await gateway.execute('return 3', 'json', event)).toMatchObject({
    structuredContent: { result: 3 },
  });
  expect(await gateway.execute('return 33', 'json', event)).toEqual({
    content: [{ type: 'text', text: 'Code exceeds configured size limit' }],
    isError: true,
  });
  for (const value of [null, 1, {}, { content: 'bad' }]) {
    runner.mockResolvedValueOnce({ result: value as number, logs: [] });
    expect(await gateway.execute('return 3', 'mcp', event)).toEqual({
      content: [{ type: 'text', text: 'Expected a native MCP result' }],
      isError: true,
    });
  }
  runner.mockResolvedValueOnce({
    result: { ...native, _meta: { private: 'x' } } as unknown as number,
    logs: [],
  });
  expect(await gateway.execute('return 3', 'mcp', event)).toEqual(native);
  runner.mockResolvedValueOnce({ result: 'x'.repeat(500) as unknown as number, logs: [] });
  expect(await gateway.execute('return 3', 'json', event)).toEqual({
    content: [{ type: 'text', text: 'Final result exceeds output limit' }],
    isError: true,
  });
  call.mockRestore();
  await gateway.close();
});
it('waits for cancelled upstream RPCs and records successes and errors accurately', async () => {
  const stats = new Stats(join(temporary(), 'stats.sqlite'));
  const response = { content: [{ type: 'text' as const, text: 'ok' }], isError: false };
  let observed: AbortSignal | undefined,
    completed = false;
  const gateway = new Gateway(
    ConfigSchema.parse({}),
    stats,
    async (_code, _limits, bridge, signal) => {
      observed = signal;
      void bridge('a', 'b', {});
      return { result: 1, logs: [] };
    },
  );
  const dispatch = vi
    .spyOn(gateway, 'dispatch')
    .mockImplementation(async (_server, _tool, _args, _event, signal) => {
      await new Promise<void>((resolve) =>
        signal?.addEventListener('abort', () => resolve(), { once: true }),
      );
      completed = true;
      return response;
    });
  const event = invocation('test', {});
  expect((await gateway.execute('return 1', 'json', event)).structuredContent).toEqual({
    result: 1,
  });
  expect(observed?.aborted).toBe(true);
  expect(completed).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(1);
  const record = vi.spyOn(stats, 'record');
  expect(await gateway.measured('call_tool', {}, async () => response)).toEqual(response);
  expect(record).toHaveBeenLastCalledWith(
    expect.objectContaining({ method: 'call_tool', requestBytes: 2 }),
    response,
    true,
  );
  expect(
    await gateway.measured('call_tool', {}, async () => {
      throw new Error('fail');
    }),
  ).toEqual({ content: [{ type: 'text', text: 'fail' }], isError: true });
  expect(record).toHaveBeenLastCalledWith(
    expect.objectContaining({ method: 'call_tool' }),
    { content: [{ type: 'text', text: 'fail' }], isError: true },
    false,
  );
});
it('checks cleanup failures and the maximum schema request size', async () => {
  const stats = new Stats(join(temporary(), 'stats.sqlite'));
  const gateway = new Gateway(
    ConfigSchema.parse({ servers: { a: { command: 'x' }, b: { command: 'y' } } }),
    stats,
  );
  const a = gateway.connections.get('a'),
    b = gateway.connections.get('b');
  if (!a || !b) throw new Error('Missing fixtures');
  const ar = vi.spyOn(a, 'refresh').mockResolvedValue(),
    br = vi.spyOn(b, 'refresh').mockResolvedValue();
  a.catalog.set('x', { name: 'x', inputSchema: { type: 'object' } });
  expect(
    await gateway.getToolSchema(
      Array.from({ length: 100 }, () => ({ server: 'a', name: 'x' })),
      'json',
      true,
    ),
  ).toMatchObject({
    missing: [],
    tools: Array.from({ length: 100 }, () => ({
      server: 'a',
      name: 'x',
      inputSchema: { type: 'object' },
    })),
  });
  expect(ar).toHaveBeenCalledTimes(1);
  expect(ar).toHaveBeenCalledWith(true);
  expect(br).not.toHaveBeenCalled();
  await expect(
    gateway.getToolSchema(Array.from({ length: 101 }, () => ({ server: 'a', name: 'x' }))),
  ).rejects.toThrow('Request between 1 and 100 tool schemas');
  await expect(gateway.searchTools('', undefined, 1.5)).rejects.toThrow(
    'limit must be between 1 and 100',
  );
  await expect(gateway.searchTools('', undefined, 101)).rejects.toThrow(
    'limit must be between 1 and 100',
  );
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
    ac = vi.spyOn(a, 'close').mockRejectedValueOnce(new Error('fail')),
    bc = vi.spyOn(b, 'close').mockResolvedValue();
  await gateway.close();
  expect(ac).toHaveBeenCalledTimes(1);
  expect(bc).toHaveBeenCalledTimes(1);
  expect(stderr).toHaveBeenLastCalledWith('One or more upstream connections failed to close\n');
  stderr.mockRestore();
});
it('accepts equal resource limits and rejects any further cumulative results', async () => {
  const native = { content: [{ type: 'text' as const, text: 'ok' }], isError: false };
  const size = payloadBytes(native);
  const script = {
    result: [
      native,
      { content: [{ type: 'text', text: 'Cumulative result limit exceeded' }], isError: true },
    ],
    logs: [],
  };
  const gateway = new Gateway(
    ConfigSchema.parse({
      limits: { memoryBytes: size, maxCalls: 3, maxOutputBytes: payloadBytes(script) },
    }),
    new Stats(join(temporary(), 'stats.sqlite')),
    async (_code, _limits, bridge) => ({
      result: [await bridge('x', 'y', {}), await bridge('x', 'y', {})],
      logs: [],
    }),
  );
  const call = vi.spyOn(gateway, 'dispatch').mockResolvedValue(native);
  const response = await gateway.execute('return 0', 'json', invocation('test', {}));
  expect(response.structuredContent).toEqual({ result: script.result });
  expect(call).toHaveBeenCalledTimes(1);
  const output = { content: [{ type: 'text' as const, text: 'one' }] };
  const measured = new Gateway(
    ConfigSchema.parse({ limits: { maxOutputBytes: payloadBytes(output) } }),
    new Stats(join(temporary(), 'stats.sqlite')),
  );
  expect(await measured.measured('test', {}, async () => output)).toEqual(output);
});

it('enforces migrated wildcard allow/deny lists in discovery, direct calls and CodeMode', async () => {
  const upstream = new McpServer({ name: 'filtered', version: '1' });
  const action = vi.fn(() => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
  for (const name of ['read_public', 'read_admin', 'write_item'])
    upstream.registerTool(name, { description: name, inputSchema: z.object({}) }, action);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await upstream.connect(st);
  const gateway = new Gateway(
    ConfigSchema.parse({
      servers: {
        filtered: {
          command: 'node',
          globToolFilters: true,
          enabledTools: ['read_*'],
          disabledTools: ['read_admin*'],
        },
      },
    }),
    new Stats(join(temporary(), 'stats.sqlite')),
    runEngine,
    () => ct,
  );
  const api = gateway.server(),
    [agent, server] = InMemoryTransport.createLinkedPair();
  await api.connect(server);
  const client = new Client({ name: 'agent', version: '1' });
  await client.connect(agent);
  try {
    const search = await client.callTool({
      name: 'search_tools',
      arguments: { query: 'read', includeSchema: true },
    });
    expect(search.structuredContent?.total).toBe(1);
    expect(search.content).toEqual([
      { type: 'text', text: JSON.stringify(search.structuredContent) },
    ]);
    expect(search.structuredContent?.typescript).toContain('read_public');
    expect(search.structuredContent?.typescript).not.toContain('read_admin');
    await expect(
      gateway.getToolSchema([{ server: 'missing', name: 'read_public' }]),
    ).rejects.toThrow('Unknown or disabled server');
    const missing = await gateway.getToolSchema([{ server: 'filtered', name: 'read_admin' }]);
    expect(missing.missing).toEqual([{ server: 'filtered', name: 'read_admin' }]);
    expect(missing).not.toHaveProperty('tools');
    expect(await gateway.dispatch('filtered', 'write_item', {}, invocation('test', {}))).toEqual({
      content: [{ type: 'text', text: 'Tool is disabled by gateway configuration' }],
      isError: true,
    });
    const result = await client.callTool({
      name: 'codemode',
      arguments: { code: 'return await codemode.filtered.read_admin({});' },
    });
    expect(result.structuredContent?.result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'Tool is disabled by gateway configuration' }],
    });
    expect(action).not.toHaveBeenCalled();
    expect(
      (
        await client.callTool({
          name: 'call_tool',
          arguments: { server: 'filtered', tool: 'read_public', arguments: {} },
        })
      ).content,
    ).toEqual([{ type: 'text', text: 'ok' }]);
    expect(action).toHaveBeenCalledTimes(1);
  } finally {
    await client.close();
    await api.close();
    await gateway.close();
    await upstream.close();
  }
});
