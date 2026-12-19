import type { Tool } from '@modelcontextprotocol/client';
import { expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  clients: [] as MockClient[],
  transports: [] as { kind: string; options: unknown }[],
}));
interface MockClient {
  metadata: unknown;
  options: { listChanged: { tools: { onChanged: () => void } } };
  connect: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  listTools: ReturnType<typeof vi.fn>;
  callTool: ReturnType<typeof vi.fn>;
  onclose?: () => void;
  onerror?: () => void;
}
vi.mock('@modelcontextprotocol/client', () => {
  class Client implements MockClient {
    connect = vi.fn(async () => {});
    close = vi.fn(async () => {});
    listTools = vi.fn(async () => ({ tools: [] }));
    callTool = vi.fn(async () => ({ content: [] }));
    onclose?: () => void;
    onerror?: () => void;
    constructor(
      readonly metadata: unknown,
      readonly options: MockClient['options'],
    ) {
      mock.clients.push(this);
    }
  }
  class SSEClientTransport {
    constructor(url: URL, options: unknown) {
      mock.transports.push({ kind: 'sse', options: { url: String(url), options } });
    }
  }
  class StreamableHTTPClientTransport {
    constructor(url: URL, options: unknown) {
      mock.transports.push({ kind: 'http', options: { url: String(url), options } });
    }
  }
  return { Client, SSEClientTransport, StreamableHTTPClientTransport };
});
vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: class {
    constructor(options: unknown) {
      mock.transports.push({ kind: 'stdio', options });
    }
  },
  getDefaultEnvironment: () => ({ PATH: '/bin' }),
}));

import { join } from 'node:path';
import { ConfigSchema, ServerSchema } from '../src/config.ts';
import { Connection, Gateway, transportFor } from '../src/gateway.ts';
import { invocation, payloadBytes, Stats } from '../src/stats.ts';
import { version } from '../src/version.ts';
import { temporary } from './helpers.ts';

const tool: Tool = {
  name: 'echo',
  description: 'Echo keys',
  inputSchema: { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] },
};
function last() {
  const item = mock.clients.at(-1);
  if (!item) throw new Error('Missing client');
  return item;
}
function connected(transport = 'x') {
  return new Connection(
    ServerSchema.parse({ command: transport, startupTimeoutMs: 1234, toolTimeoutMs: 2345 }),
    10000,
    5000,
    vi.fn(() => ({}) as never),
  );
}
it('configures each real MCP transport with exact auth and subprocess settings', () => {
  vi.stubEnv('API_TOKEN', 'secret');
  try {
    transportFor(
      ServerSchema.parse({
        command: 'node',
        args: ['s.js'],
        cwd: '/project',
        env: { X: 'value' },
        envVars: ['API_TOKEN'],
      }),
      12345,
    );
    expect(mock.transports.at(-1)).toEqual({
      kind: 'stdio',
      options: {
        command: 'node',
        args: ['s.js'],
        cwd: '/project',
        env: { PATH: '/bin', X: 'value', API_TOKEN: 'secret' },
        maxBufferSize: 12345,
      },
    });
    for (const transport of ['http', 'sse'] as const) {
      transportFor(
        ServerSchema.parse({
          transport,
          url: 'https://example.com/mcp',
          headers: { X: 'y' },
          bearerTokenEnvVar: 'API_TOKEN',
        }),
        12345,
      );
      expect(mock.transports.at(-1)).toEqual({
        kind: transport,
        options: {
          url: 'https://example.com/mcp',
          options: { requestInit: { headers: { authorization: 'Bearer secret', x: 'y' } } },
        },
      });
    }
    expect(() => transportFor(ServerSchema.parse({ enabled: false }), 1)).toThrow(
      'Missing stdio command',
    );
    expect(() =>
      transportFor(ServerSchema.parse({ enabled: false, transport: 'http' }), 1),
    ).toThrow('Missing upstream URL');
  } finally {
    vi.unstubAllEnvs();
  }
});
it('coalesces refreshes, respects expiry, notifications and closure', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  const connection = connected();
  try {
    const first = connection.refresh();
    const client = last();
    client.listTools.mockResolvedValue({ tools: [tool] });
    await Promise.all([first, connection.refresh()]);
    expect(client.metadata).toEqual({ name: 'mcp-to-codemode', version });
    expect(client.connect).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ timeout: 1234, signal: expect.any(AbortSignal) }),
    );
    expect(client.listTools).toHaveBeenCalledWith(undefined, {
      timeout: 1234,
      cacheMode: 'refresh',
    });
    expect(client.listTools).toHaveBeenCalledTimes(1);
    expect(connection.catalog.get('echo')).toEqual(tool);
    expect(connection.status).toBe('connected');
    now.mockReturnValue(10999);
    await connection.refresh();
    expect(client.listTools).toHaveBeenCalledTimes(1);
    now.mockReturnValue(11000);
    await connection.refresh();
    expect(client.listTools).toHaveBeenCalledTimes(2);
    client.listTools.mockResolvedValue({ tools: [{ ...tool, name: 'changed' }] });
    client.options.listChanged.tools.onChanged();
    await connection.refresh();
    expect(client.listTools).toHaveBeenCalledTimes(3);
    expect([...connection.catalog.keys()]).toEqual(['changed']);
    client.onerror?.();
    await connection.refresh();
    expect(client.listTools).toHaveBeenCalledTimes(4);
    client.onclose?.();
    expect(connection.status).toBe('unavailable');
    expect(connection.catalog.size).toBe(0);
    expect(connection.client).toBeUndefined();
    const refreshing = connection.refresh();
    const second = last();
    second.listTools.mockResolvedValue({ tools: [tool] });
    await refreshing;
    await connection.close();
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(connection.client).toBeUndefined();
  } finally {
    now.mockRestore();
    await connection.close();
  }
});
it('records exact upstream metrics, errors and schema boundaries', async () => {
  const connection = connected();
  const refreshing = connection.refresh();
  const client = last();
  client.listTools.mockResolvedValue({
    tools: [
      {
        ...tool,
        inputSchema: { ...tool.inputSchema, $schema: 'http://json-schema.org/draft-07/schema#' },
      },
    ],
  });
  await refreshing;
  const event = invocation('test', {});
  const now = vi.spyOn(performance, 'now').mockReturnValueOnce(100).mockReturnValueOnce(400);
  try {
    const native = { content: [{ type: 'text', text: 'ok' }], structuredContent: { x: 1 } };
    client.callTool.mockResolvedValueOnce({ ...native, _meta: { hidden: 'secret' } });
    const expected = { ...native, isError: false };
    const size = payloadBytes(expected);
    const signal = new AbortController().signal;
    expect(await connection.call('echo', { x: 1 }, event, 'x', size, signal)).toEqual(expected);
    expect(client.callTool).toHaveBeenCalledWith(
      { name: 'echo', arguments: { x: 1 } },
      { timeout: 2345, signal },
    );
    expect(event.upstream[0]).toEqual({
      server: 'x',
      elapsedMs: 300,
      requestBytes: payloadBytes({ name: 'echo', arguments: { x: 1 } }),
      responseBytes: size,
      success: true,
    });
    client.callTool.mockResolvedValueOnce({ ...native, isError: true });
    expect((await connection.call('echo', { x: 1 }, event, 'x', 1000)).isError).toBe(true);
    expect(event.upstream.at(-1)?.success).toBe(false);
    client.callTool.mockResolvedValueOnce(native);
    expect((await connection.call('echo', { x: 1 }, event, 'x', size - 1)).content).toEqual([
      { type: 'text', text: 'Upstream result exceeds configured size limit' },
    ]);
    expect(event.upstream.at(-1)).toMatchObject({ success: false, responseBytes: size });
    client.callTool.mockRejectedValueOnce('unknown');
    expect((await connection.call('echo', { x: 1 }, event, 'x', 1000)).content).toEqual([
      { type: 'text', text: 'Upstream call failed (Error); outcome may be unknown' },
    ]);
    expect(event.upstream.at(-1)?.success).toBe(false);
    expect((await connection.call('echo', { x: 'bad' }, event, 'x', 1000)).content).toEqual([
      { type: 'text', text: 'Arguments do not match tool input schema' },
    ]);
  } finally {
    now.mockRestore();
    await connection.close();
  }
});
it('backs off after failed discovery, handles cleanup errors and retries on explicit refresh', async () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
    now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  const connection = connected();
  try {
    const loading = connection.refresh();
    const client = last();
    client.listTools.mockRejectedValueOnce(new Error('failure'));
    client.close.mockRejectedValueOnce(new Error('close'));
    await loading;
    expect(connection.status).toBe('unavailable');
    expect(stderr.mock.calls.map((call) => call[0])).toEqual([
      'Upstream discovery failed (Error)\n',
      'Upstream cleanup failed\n',
    ]);
    now.mockReturnValue(5999);
    await connection.refresh();
    expect(last()).toBe(client);
    now.mockReturnValue(6000);
    const retry = connection.refresh();
    const second = last();
    expect(second).not.toBe(client);
    second.listTools.mockResolvedValue({ tools: [tool] });
    await retry;
    expect(connection.status).toBe('connected');
  } finally {
    await connection.close();
    stderr.mockRestore();
    now.mockRestore();
  }
});
it('serializes calls per server and permits explicit parallelism', async () => {
  for (const parallel of [false, true]) {
    const connection = new Connection(
      ServerSchema.parse({ command: 'x', parallel }),
      10000,
      1000,
      () => ({}) as never,
    );
    const loading = connection.refresh();
    const client = last();
    client.listTools.mockResolvedValue({ tools: [tool] });
    await loading;
    let release!: () => void;
    client.callTool.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ content: [] });
        }),
    );
    const event = invocation('test', {}),
      first = connection.call('echo', { x: 1 }, event, 'x', 1000);
    await vi.waitFor(() => expect(client.callTool).toHaveBeenCalledTimes(1));
    const second = connection.call('echo', { x: 2 }, event, 'x', 1000);
    await Promise.resolve();
    await Promise.resolve();
    if (parallel) {
      await vi.waitFor(() => expect(client.callTool).toHaveBeenCalledTimes(2));
    } else expect(client.callTool).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(client.callTool).toHaveBeenCalledTimes(2);
    await connection.close();
  }
});
it('ranks and limits discovery results deterministically', async () => {
  const stats = new Stats(join(temporary(), 'stats.sqlite'));
  const gateway = new Gateway(
    ConfigSchema.parse({
      servers: { a: { command: 'a' }, b: { command: 'b' } },
      limits: { maxResultBytes: 200000 },
    }),
    stats,
    undefined,
    () => ({}) as never,
  );
  const started = gateway.refresh();
  const [a, b] = mock.clients.slice(-2);
  a.listTools.mockResolvedValue({
    tools: [
      { name: 'zzz', description: 'needle', inputSchema: { type: 'object' } },
      { name: 'needle', description: 'needle', inputSchema: { type: 'object' } },
      { name: 'no-description', inputSchema: { type: 'object' } },
    ],
  });
  b.listTools.mockResolvedValue({
    tools: [{ name: 'needle', description: 'the needle', inputSchema: { type: 'object' } }],
  });
  await started;
  expect(await gateway.searchTools('NEEDLE', undefined, 2)).toEqual({
    tools: [
      { server: 'a', name: 'needle', description: 'needle' },
      { server: 'b', name: 'needle', description: 'the needle' },
    ],
    total: 3,
  });
  expect(await gateway.searchTools('', 'a', 100)).toEqual({
    tools: [
      { server: 'a', name: 'needle', description: 'needle' },
      { server: 'a', name: 'no-description', description: '' },
      { server: 'a', name: 'zzz', description: 'needle' },
    ],
    total: 3,
  });
  expect(await gateway.searchTools(' no-description ', undefined, 20)).toEqual({
    tools: [{ server: 'a', name: 'no-description', description: '' }],
    total: 1,
  });
  expect(await gateway.getToolSchema([{ server: 'a', name: 'needle' }], 'json')).toEqual({
    missing: [],
    tools: [
      { server: 'a', name: 'needle', description: 'needle', inputSchema: { type: 'object' } },
    ],
  });
  await gateway.close();
});
it('refreshes unknown tool names and preserves the cache on ordinary discovery', async () => {
  const stats = new Stats(join(temporary(), 'stats.sqlite'));
  const factory = vi.fn(() => ({}) as never);
  const gateway = new Gateway(
    ConfigSchema.parse({ servers: { a: { command: 'x' } }, limits: { maxResultBytes: 12 } }),
    stats,
    undefined,
    factory,
  );
  expect(await gateway.listServers()).toEqual({
    servers: [{ server: 'a', status: 'pending', toolCount: 0 }],
  });
  expect(factory).not.toHaveBeenCalled();
  await gateway.initialize();
  expect(factory).not.toHaveBeenCalled();
  const loading = gateway.refresh();
  const client = last();
  client.listTools.mockResolvedValue({ tools: [{ ...tool, title: 'Needle title' }] });
  await loading;
  expect(factory).toHaveBeenCalledWith(gateway.config.servers.a, 1024 * 1024 + 65536);
  expect((await gateway.searchTools('NEEDLE')).tools).toEqual([
    { server: 'a', name: 'echo', description: 'Echo keys' },
  ]);
  expect(client.listTools).toHaveBeenCalledTimes(1);
  await gateway.searchTools('needle', 'a', 20, false, true);
  expect(client.listTools).toHaveBeenCalledTimes(2);
  await gateway.getToolSchema([{ server: 'a', name: 'echo' }]);
  expect(client.listTools).toHaveBeenCalledTimes(2);
  await gateway.getToolSchema([{ server: 'a', name: 'echo' }], 'typescript', true);
  expect(client.listTools).toHaveBeenCalledTimes(3);
  client.listTools.mockResolvedValueOnce({ tools: [tool, { ...tool, name: 'new' }] });
  const event = invocation('test', {});
  const output = await gateway.dispatch('a', 'new', { x: 1 }, event);
  expect(output.isError).toBe(true);
  expect(client.callTool).toHaveBeenCalledWith(
    { name: 'new', arguments: { x: 1 } },
    expect.objectContaining({ timeout: 60000 }),
  );
  expect(client.listTools).toHaveBeenCalledTimes(4);
  const missing = await gateway.dispatch('a', 'missing', { x: 1 }, event);
  expect(missing).toEqual({
    content: [{ type: 'text', text: 'Unknown upstream tool' }],
    isError: true,
  });
  expect(client.listTools).toHaveBeenCalledTimes(5);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  await gateway.close();
  expect(stderr).not.toHaveBeenCalled();
  stderr.mockRestore();
});
it('limits concurrency between distinct MCP servers', async () => {
  const stats = new Stats(join(temporary(), 'stats.sqlite'));
  const gateway = new Gateway(
    ConfigSchema.parse({
      servers: { a: { command: 'x' }, b: { command: 'y' } },
      limits: { parallelServers: 1, maxResultBytes: 2 * 1024 * 1024 },
    }),
    stats,
    undefined,
    () => ({}) as never,
  );
  const a = gateway.connections.get('a'),
    b = gateway.connections.get('b');
  if (!a || !b) throw new Error('Missing fixture');
  let release!: () => void;
  const first = vi.spyOn(a, 'call').mockImplementation(
    () =>
      new Promise((resolve) => {
        release = () => resolve({ content: [] });
      }),
  );
  const second = vi.spyOn(b, 'call').mockResolvedValue({ content: [] });
  const event = invocation('test', {});
  const one = gateway.dispatch('a', 'x', {}, event),
    two = gateway.dispatch('b', 'x', {}, event);
  await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(1));
  expect(second).not.toHaveBeenCalled();
  release();
  await Promise.all([one, two]);
  expect(second).toHaveBeenCalledTimes(1);
  await gateway.close();
});

it('expands migrated connection references without exposing unresolved credentials', () => {
  vi.stubEnv('FIXTURE_COMMAND', 'C:\\Program Files\\node.exe');
  vi.stubEnv('FIXTURE_ARG', 'argument with spaces');
  vi.stubEnv('FIXTURE_CWD', 'C:\\workspace space');
  vi.stubEnv('FIXTURE_HOST', 'example.test');
  try {
    transportFor(
      ServerSchema.parse({
        command: `\${FIXTURE_COMMAND}`,
        args: [`\${FIXTURE_ARG}`],
        cwd: `\${FIXTURE_CWD}`,
        expandConnection: true,
      }),
      100,
    );
    expect(mock.transports.at(-1)).toMatchObject({
      kind: 'stdio',
      options: {
        command: 'C:\\Program Files\\node.exe',
        args: ['argument with spaces'],
        cwd: 'C:\\workspace space',
      },
    });
    transportFor(
      ServerSchema.parse({
        transport: 'http',
        url: `https://\${FIXTURE_HOST}/mcp`,
        expandConnection: true,
      }),
      100,
    );
    expect(mock.transports.at(-1)).toMatchObject({
      kind: 'http',
      options: { url: 'https://example.test/mcp' },
    });
    vi.stubEnv('FIXTURE_HOST', 'user:secret@example.test');
    expect(() =>
      transportFor(
        ServerSchema.parse({
          transport: 'http',
          url: `https://\${FIXTURE_HOST}/mcp`,
          expandConnection: true,
        }),
        100,
      ),
    ).toThrow('Invalid upstream URL');
    vi.stubEnv('FIXTURE_HOST', 'user@example.test');
    expect(() =>
      transportFor(
        ServerSchema.parse({
          transport: 'http',
          url: `https://\${FIXTURE_HOST}/mcp`,
          expandConnection: true,
        }),
        100,
      ),
    ).toThrow('Invalid upstream URL');
    vi.stubEnv('FIXTURE_HOST', undefined);
    expect(() =>
      transportFor(
        ServerSchema.parse({
          transport: 'http',
          url: `https://\${FIXTURE_HOST}/mcp`,
          expandConnection: true,
        }),
        100,
      ),
    ).toThrow('Missing environment variable: FIXTURE_HOST');
    for (const url of ['ftp://example.test', 'file:///test'])
      expect(() =>
        transportFor({ ...ServerSchema.parse({ command: 'node' }), transport: 'http', url }, 100),
      ).toThrow('Invalid upstream URL');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('does not expand legacy connection arguments without an explicit option', () => {
  vi.stubEnv('FIXTURE_ARG', 'resolved');
  try {
    transportFor(
      ServerSchema.parse({
        command: `\${FIXTURE_ARG}`,
        args: [`\${FIXTURE_ARG}`],
        cwd: `\${FIXTURE_ARG}`,
      }),
      100,
    );
    expect(mock.transports.at(-1)).toMatchObject({
      kind: 'stdio',
      options: { command: `\${FIXTURE_ARG}`, args: [`\${FIXTURE_ARG}`], cwd: `\${FIXTURE_ARG}` },
    });
    transportFor(
      ServerSchema.parse({ transport: 'http', url: `https://example.test/\${FIXTURE_ARG}` }),
      100,
    );
    expect(mock.transports.at(-1)).toMatchObject({
      kind: 'http',
      options: { url: 'https://example.test/$%7BFIXTURE_ARG%7D' },
    });
  } finally {
    vi.unstubAllEnvs();
  }
});
