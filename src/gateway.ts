import {
  type CallToolResult,
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  type Tool,
  type Transport,
} from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { McpServer, type CallToolResult as ServerResult } from '@modelcontextprotocol/server';
import { Ajv } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { z } from 'zod';
import { type Config, environment, expand, headers, permits, type ServerConfig } from './config.ts';
import { declarations } from './declarations.ts';
import { runSandbox, type SandboxRunner } from './sandbox.ts';
import { type Invocation, invocation, payloadBytes, type Stats } from './stats.ts';
import { version } from './version.ts';

export const errorResult = (text: string): CallToolResult => ({
  content: [{ type: 'text', text }],
  isError: true,
});
const result = (data: Record<string, unknown>): ServerResult => ({
  content: [{ type: 'text', text: JSON.stringify(data) }],
  structuredContent: data,
});
const warning = (message: string) => process.stderr.write(`${message}\n`);
export function transportFor(config: ServerConfig, maxBufferSize: number): Transport {
  if (config.transport === 'stdio') {
    if (!config.command) throw new Error('Missing stdio command');
    return new StdioClientTransport({
      command: expand(config.command, config.expandConnection ?? false),
      args: config.args.map((arg) => expand(arg, config.expandConnection ?? false)),
      cwd:
        config.cwd === undefined ? undefined : expand(config.cwd, config.expandConnection ?? false),
      env: { ...getDefaultEnvironment(), ...environment(config) },
      maxBufferSize,
    });
  }
  if (!config.url) throw new Error('Missing upstream URL');
  const url = new URL(expand(config.url, config.expandConnection ?? false));
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Invalid upstream URL');
  const options = { requestInit: { headers: headers(config) } };
  return config.transport === 'sse'
    ? new SSEClientTransport(url, options)
    : new StreamableHTTPClientTransport(url, options);
}
const ajv = new Ajv({ strict: false, validateSchema: true, addUsedSchema: false });
const ajv2020 = new Ajv2020({ strict: false, validateSchema: true, addUsedSchema: false });
export class Connection {
  client?: Client;
  catalog = new Map<string, Tool>();
  status: 'pending' | 'connected' | 'unavailable' = 'pending';
  private expires = 0;
  private revision = 0;
  private refreshTask?: Promise<void>;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(
    readonly config: ServerConfig,
    readonly ttl: number,
    readonly maxBufferSize: number,
    private readonly transportFactory = transportFor,
  ) {}
  invalidate(): void {
    this.revision++;
    this.expires = 0;
  }
  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.invalidate();
    if (client) await client.close();
  }
  async refresh(force = false): Promise<void> {
    if (this.refreshTask) return this.refreshTask;
    if (!force && this.expires > Date.now()) return;
    this.refreshTask = this.load();
    try {
      await this.refreshTask;
    } finally {
      this.refreshTask = undefined;
    }
  }
  private async load(): Promise<void> {
    try {
      if (!this.client) {
        const client = new Client(
          { name: 'mcp-to-codemode', version },
          { listChanged: { tools: { onChanged: () => this.invalidate() } } },
        );
        client.onclose = () => {
          if (this.client === client) {
            this.client = undefined;
            this.invalidate();
            this.status = 'unavailable';
            this.catalog.clear();
          }
        };
        client.onerror = () => this.invalidate();
        this.client = client;
        await client.connect(this.transportFactory(this.config, this.maxBufferSize), {
          timeout: this.config.startupTimeoutMs,
          signal: AbortSignal.timeout(this.config.startupTimeoutMs),
        });
      }
      const revision = this.revision;
      const { tools } = await this.client.listTools(undefined, {
        timeout: this.config.startupTimeoutMs,
        cacheMode: 'refresh',
      });
      this.catalog = new Map(
        tools.filter((tool) => permits(this.config, tool.name)).map((tool) => [tool.name, tool]),
      );
      this.expires = revision === this.revision ? Date.now() + this.ttl : 0;
      this.status = 'connected';
    } catch (error) {
      this.catalog.clear();
      this.status = 'unavailable';
      warning(`Upstream discovery failed (${error instanceof Error ? error.name : 'Error'})`);
      try {
        await this.close();
      } catch {
        warning('Upstream cleanup failed');
      }
      this.expires = Date.now() + Math.min(5000, this.ttl);
    }
  }
  async call(
    name: string,
    args: Record<string, unknown>,
    event: Invocation,
    server: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    const execute = () => this.invoke(name, args, event, server, maxBytes, signal);
    if (this.config.parallel) return execute();
    const call = this.tail.then(execute);
    this.tail = call.catch(() => undefined);
    return call;
  }
  private async invoke(
    name: string,
    args: Record<string, unknown>,
    event: Invocation,
    server: string,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    if (signal?.aborted) return errorResult('Execution cancelled');
    if (!permits(this.config, name))
      return errorResult('Tool is disabled by gateway configuration');
    await this.refresh();
    if (!this.client || this.status !== 'connected')
      return errorResult('Upstream server is unavailable');
    if (!this.catalog.has(name)) await this.refresh(true);
    const tool = this.catalog.get(name),
      client = this.client;
    if (!tool || !client) return errorResult('Unknown upstream tool');
    try {
      const validator =
        typeof tool.inputSchema.$schema === 'string' &&
        tool.inputSchema.$schema.includes('draft-07')
          ? ajv
          : ajv2020;
      if (!validator.validate(tool.inputSchema, args))
        return errorResult('Arguments do not match tool input schema');
    } catch {
      return errorResult('Unable to validate upstream input schema');
    }
    if (signal?.aborted) return errorResult('Execution cancelled');
    const started = performance.now();
    let answer = errorResult('Upstream call interrupted; outcome may be unknown'),
      size = 0,
      success = false;
    try {
      const { _meta: _, ...response } = await client.callTool(
        { name, arguments: args },
        { timeout: this.config.toolTimeoutMs, signal },
      );
      answer = { ...response, isError: response.isError ?? false };
      size = payloadBytes(answer);
      success = !answer.isError;
      if (size > maxBytes) {
        answer = errorResult('Upstream result exceeds configured size limit');
        success = false;
      }
    } catch (error) {
      this.invalidate();
      answer = errorResult(
        `Upstream call failed (${error instanceof Error ? error.name : 'Error'}); outcome may be unknown`,
      );
    } finally {
      event.upstream.push({
        server,
        elapsedMs: performance.now() - started,
        requestBytes: payloadBytes({ name, arguments: args }),
        responseBytes: size || payloadBytes(answer),
        success,
      });
    }
    return answer;
  }
}
class Semaphore {
  private active = 0;
  private queue: (() => void)[] = [];
  constructor(readonly limit: number) {}
  async use<T>(action: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.queue.push(resolve));
    else this.active++;
    try {
      return await action();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }
}
const ToolRef = z.object({ server: z.string(), name: z.string() });
export class Gateway {
  readonly connections: Map<string, Connection>;
  private semaphore: Semaphore;
  constructor(
    readonly config: Config,
    readonly stats: Stats,
    private readonly runner: SandboxRunner = runSandbox,
    transportFactory = transportFor,
  ) {
    this.connections = new Map(
      Object.entries(config.servers)
        .filter(([, server]) => server.enabled)
        .map(([name, server]) => [
          name,
          new Connection(
            server,
            config.limits.catalogTtlMs,
            Math.max(config.limits.maxResultBytes, 1024 * 1024) + 65536,
            transportFactory,
          ),
        ]),
    );
    this.semaphore = new Semaphore(config.limits.parallelServers);
  }
  async refresh(server?: string, force = false): Promise<void> {
    const connection = server === undefined ? undefined : this.connections.get(server);
    if (server !== undefined && !connection) throw new Error('Unknown or disabled server');
    const selected = connection ? [connection] : [...this.connections.values()];
    await Promise.all(selected.map((item) => this.semaphore.use(() => item.refresh(force))));
  }
  async initialize(): Promise<void> {
    const required = [...this.connections].filter(([, connection]) => connection.config.required);
    await Promise.all(required.map(([name]) => this.refresh(name)));
    if (required.some(([, connection]) => connection.status !== 'connected'))
      throw new Error('Required upstream server is unavailable');
  }
  async close(): Promise<void> {
    const results = await Promise.allSettled(
      [...this.connections.values()].map((connection) => connection.close()),
    );
    if (results.some((item) => item.status === 'rejected'))
      warning('One or more upstream connections failed to close');
  }
  async listServers(refresh = false) {
    if (refresh) await this.refresh(undefined, true);
    return {
      servers: [...this.connections]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([server, connection]) => ({
          server,
          status: connection.status,
          toolCount: connection.catalog.size,
        })),
    };
  }
  async searchTools(
    query = '',
    server?: string,
    limit = 20,
    includeSchema = false,
    refresh = false,
  ) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new Error('limit must be between 1 and 100');
    await this.refresh(server, refresh);
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const matches: { server: string; tool: Tool; score: number }[] = [];
    for (const [name, connection] of this.connections) {
      if (server !== undefined && server !== name) continue;
      for (const tool of connection.catalog.values()) {
        const title = `${name} ${tool.name} ${tool.title ?? ''}`.toLowerCase(),
          description = (tool.description ?? '').toLowerCase();
        const score = words.reduce(
          (total, word) =>
            total + 3 * Number(title.includes(word)) + Number(description.includes(word)),
          0,
        );
        if (!words.length || score) matches.push({ server: name, tool, score });
      }
    }
    matches.sort(
      (a, b) =>
        b.score - a.score ||
        a.server.localeCompare(b.server) ||
        a.tool.name.localeCompare(b.tool.name),
    );
    const selected = matches.slice(0, limit);
    return {
      tools: selected.map(({ server, tool }) => ({
        server,
        name: tool.name,
        description: (tool.description ?? '').slice(0, 512),
      })),
      total: matches.length,
      ...(includeSchema ? { typescript: declarations(selected) } : {}),
    };
  }
  async getToolSchema(
    refs: z.infer<typeof ToolRef>[],
    format: 'typescript' | 'json' | 'both' = 'typescript',
    refresh = false,
  ) {
    if (!refs.length || refs.length > 100)
      throw new Error('Request between 1 and 100 tool schemas');
    await Promise.all(
      [...new Set(refs.map((ref) => ref.server))].map((server) => this.refresh(server, refresh)),
    );
    const selected = refs.flatMap((ref) => {
      const tool = this.connections.get(ref.server)?.catalog.get(ref.name);
      return tool ? [{ server: ref.server, tool }] : [];
    });
    const missing = refs.filter(
      (ref) => !selected.some((item) => item.server === ref.server && item.tool.name === ref.name),
    );
    return {
      missing,
      ...(format !== 'json' ? { typescript: declarations(selected) } : {}),
      ...(format !== 'typescript'
        ? {
            tools: selected.map(({ server, tool: { _meta: _, ...tool } }) => ({ server, ...tool })),
          }
        : {}),
    };
  }
  async dispatch(
    server: string,
    tool: string,
    args: unknown,
    event: Invocation,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    if (
      typeof server !== 'string' ||
      typeof tool !== 'string' ||
      typeof args !== 'object' ||
      args === null ||
      Array.isArray(args)
    )
      return errorResult('Tool call requires server, tool and arguments object');
    const connection = this.connections.get(server);
    if (!connection) return errorResult('Unknown or disabled server');
    if (payloadBytes(args) > this.config.limits.maxResultBytes)
      return errorResult('Arguments exceed configured size limit');
    return this.semaphore.use(() =>
      connection.call(
        tool,
        args as Record<string, unknown>,
        event,
        server,
        this.config.limits.maxResultBytes,
        signal,
      ),
    );
  }
  async execute(
    code: string,
    output: 'json' | 'mcp',
    event: Invocation,
    signal?: AbortSignal,
  ): Promise<ServerResult> {
    const limits = this.config.limits;
    if (Buffer.byteLength(code) > limits.maxCodeBytes)
      return errorResult('Code exceeds configured size limit');
    const controller = new AbortController();
    const effective = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let calls = 0,
      received = 0;
    const pending = new Set<Promise<CallToolResult>>();
    try {
      const response = await this.runner(
        code,
        limits,
        async (server, tool, args) => {
          if (++calls > limits.maxCalls) return errorResult('Maximum upstream calls exceeded');
          if (received >= limits.memoryBytes)
            return errorResult('Cumulative result limit exceeded');
          const task = this.dispatch(server, tool, args, event, effective);
          pending.add(task);
          const value = await task.finally(() => pending.delete(task));
          received += payloadBytes(value);
          return received > limits.memoryBytes
            ? errorResult('Cumulative result limit exceeded')
            : value;
        },
        effective,
      );
      if (payloadBytes(response) > limits.maxOutputBytes)
        return errorResult('Final result exceeds output limit');
      if (output === 'mcp') {
        const raw = response.result;
        if (!raw || typeof raw !== 'object' || !('content' in raw) || !Array.isArray(raw.content))
          return errorResult('Expected a native MCP result');
        const { _meta: _, ...native } = raw as CallToolResult;
        return native;
      }
      return result({
        result: response.result,
        ...(response.logs.length ? { logs: response.logs } : {}),
      });
    } finally {
      controller.abort();
      await Promise.allSettled(pending);
    }
  }
  async measured(
    method: string,
    args: unknown,
    operation: (event: Invocation) => Promise<ServerResult>,
  ): Promise<ServerResult> {
    const event = invocation(method, args);
    let response: ServerResult;
    try {
      response = await operation(event);
    } catch (error) {
      response = errorResult(error instanceof Error ? error.message : 'Gateway operation failed');
    }
    if (payloadBytes(response) > this.config.limits.maxOutputBytes)
      response = errorResult('Result exceeds configured output limit');
    try {
      this.stats.record(event, response, !response.isError);
    } catch {
      warning('Statistics recording failed');
    }
    return response;
  }
  server(): McpServer {
    const server = new McpServer(
      { name: 'mcp-to-codemode', version },
      {
        instructions:
          'Discover tools with list_servers, search_tools and get_tool_schema. Use codemode to chain TypeScript calls, or call_tool for exactly one upstream call. Upstream names are accessible through the codemode API.',
      },
    );
    const readOnly = { readOnlyHint: true, destructiveHint: false };
    const write = { readOnlyHint: false, destructiveHint: true };
    server.registerTool(
      'list_servers',
      {
        description: 'List upstream servers and status; refresh to connect and discover.',
        inputSchema: z.object({ refresh: z.boolean().default(false) }),
        annotations: readOnly,
      },
      (args) =>
        this.measured('list_servers', args, async () =>
          result(await this.listServers(args.refresh)),
        ),
    );
    server.registerTool(
      'search_tools',
      {
        description: 'Search by keyword and server. includeSchema returns TypeScript declarations.',
        inputSchema: z.object({
          query: z.string().default(''),
          server: z.string().optional(),
          limit: z.number().int().min(1).max(100).default(20),
          includeSchema: z.boolean().default(false),
          refresh: z.boolean().default(false),
        }),
        annotations: readOnly,
      },
      (args) =>
        this.measured('search_tools', args, async () =>
          result(
            await this.searchTools(
              args.query,
              args.server,
              args.limit,
              args.includeSchema,
              args.refresh,
            ),
          ),
        ),
    );
    server.registerTool(
      'get_tool_schema',
      {
        description:
          'Retrieve TypeScript API signatures for selected tools; format=json or both includes original schemas.',
        inputSchema: z.object({
          tools: z.array(ToolRef).min(1).max(100),
          format: z.enum(['typescript', 'json', 'both']).default('typescript'),
          refresh: z.boolean().default(false),
        }),
        annotations: readOnly,
      },
      (args) =>
        this.measured('get_tool_schema', args, async () =>
          result(await this.getToolSchema(args.tools, args.format, args.refresh)),
        ),
    );
    server.registerTool(
      'codemode',
      {
        description:
          'Execute a TypeScript async function body. Await codemode[server][tool](args), use Promise.all for parallel calls, and return a final value or console.log outputs. output=mcp forwards a native MCP result.',
        inputSchema: z.object({
          code: z.string(),
          output: z.enum(['json', 'mcp']).default('json'),
        }),
        annotations: write,
      },
      (args, context) =>
        this.measured('codemode', args, (event) =>
          this.execute(args.code, args.output, event, context.mcpReq.signal),
        ),
    );
    server.registerTool(
      'call_tool',
      {
        description:
          'Invoke exactly one discovered upstream tool with arguments. Use this for one-off calls; use codemode for chained or filtered workflows.',
        inputSchema: z.object({
          server: z.string(),
          tool: z.string(),
          arguments: z.record(z.string(), z.unknown()),
        }),
        annotations: write,
      },
      (args, context) =>
        this.measured('call_tool', args, (event) =>
          this.dispatch(args.server, args.tool, args.arguments, event, context.mcpReq.signal),
        ),
    );
    return server;
  }
}
