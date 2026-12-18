# MCP-to-CodeMode

An installable, local MCP gateway that makes tools available as a searchable TypeScript API. Chain calls, process intermediate results and return only the useful output. For a single upstream call, use the gateway's `call_tool` fast path.

## Install

Requires Node.js 22.13+ on macOS or Linux.

```sh
npm ci
npm run build
npm install -g .
mcp-to-codemode --help
```

The npm package can also be created with `npm pack` and installed from the resulting tarball.

## Migrate Codex or Kiro

```sh
mcp-to-codemode setup codex --dry-run
mcp-to-codemode setup codex
mcp-to-codemode setup kiro --dry-run
mcp-to-codemode setup kiro
```

Setup reads the user's MCP configuration and, when present, the selected project's MCP configuration. It imports enabled servers, registers one gateway, preserves configured tool allow/deny lists, and disables the migrated direct entries. Restart or reload the harness after migration.

- Codex uses `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) and `<project>/.codex/config.toml`.
- Kiro uses `~/.kiro/settings/mcp.json` and `<project>/.kiro/settings/mcp.json`.
- `--scope user|project|all` selects the scope (default `all`). `--project PATH` selects the project directory (default current directory).
- `--undo` restores the latest migration for the same harness, scope and project. Setup records exact private backups, detects external edits and refuses an undo that would invalidate a dependent project profile.

The gateway configuration and SQLite metrics are stored in the user's private application config directory (`~/Library/Application Support/mcp-to-codemode` on macOS, `$XDG_CONFIG_HOME/mcp-to-codemode` or `~/.config/mcp-to-codemode` on Linux). Override with `MCP_TO_CODEMODE_HOME`. Codex TOML is serialized during migration; comments/formatting can change, while unrelated configuration values are retained. The backup restores original bytes.

Setup handles user-controlled local MCP settings, including stdio, Streamable HTTP and legacy SSE, environment/static-header authentication, timeouts and tool filters. Explicit unsupported settings abort migration before the harness is changed. Interactive OAuth, managed/plugin MCP servers, Kiro custom agents, and MCP resources/prompts are outside V1. A remote server that requires OAuth without declaring it in the source config will report unavailable until configured with supported credentials. Harness-native tools and permission policies are controlled by the harness. Both gateway execution tools require normal harness approval.

## Manual configuration

Create a private JSON file and run `mcp-to-codemode serv --config /absolute/path/config.json` under any stdio MCP client.

```json
{
  "version": 1,
  "servers": {
    "local": {
      "transport": "stdio",
      "command": "node",
      "args": ["/absolute/path/server.js"],
      "envVars": ["API_TOKEN"],
      "disabledTools": ["delete"]
    },
    "remote": {
      "transport": "http",
      "url": "https://example.com/mcp",
      "bearerTokenEnvVar": "MCP_TOKEN"
    }
  }
}
```

Use `transport: "sse"` for legacy SSE. Optional server fields include `cwd`, `env`, `headers`, `envHeaders`, `expandEnv`, `enabledTools`, `enabled`, `startupTimeoutMs`, `toolTimeoutMs`, `required` and `parallel`. `parallel` defaults to false. `expandEnv` enables `${VARIABLE}` expansion in environment values and headers. Missing referenced variables cause discovery to fail without logging credential values.

The optional `limits` object configures `deadlineMs` (120000), `cpuMs` (5000), `memoryBytes` (67108864), `maxCalls` (128), `maxCodeBytes` (65536), `maxResultBytes` (8388608), `maxOutputBytes` (262144), `catalogTtlMs` (60000) and `parallelServers` (8).

## Gateway tools

| Tool              | Purpose                                                                                                                                                  |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_servers`    | List server aliases, status and tool counts; `refresh: true` connects and discovers.                                                                     |
| `search_tools`    | Keyword discovery, optional server filter, and optional TypeScript declarations with `includeSchema: true`.                                              |
| `get_tool_schema` | Request tool references `{server, name}` and receive TypeScript API declarations. `format: "json"` returns original MCP metadata; `"both"` returns both. |
| `codemode`        | Execute a TypeScript async function body in an isolated runtime.                                                                                         |
| `call_tool`       | Directly invoke exactly one upstream tool, using `{server, tool, arguments}`.                                                                            |

Discovery refreshes cached catalogs after list-change notifications or the configured expiry. A remote server's policy filters apply to discovery and to both execution paths.

For example, the generated API might be:

```ts
type McpResult<T> = { content: unknown[]; structuredContent?: T; isError: boolean };
declare const codemode: {
  github: {
    list_issues: (args: {
      repo: string;
    }) => Promise<McpResult<{ issues: { title: string; state: string }[] }>>;
  };
};
```

In the `codemode` tool's `code` argument, write TypeScript statements and return a final value. Bracket notation supports arbitrary server and tool names.

```ts
const response = await codemode.github.list_issues({ repo: 'my-project' });
if (response.isError) return response.content;
return response.structuredContent?.issues
  .filter(issue => issue.state === 'open')
  .map(issue => issue.title);
```

`Promise.all` runs independent calls concurrently (subject to per-server parallel settings). `console.log` captures output in the final result. Return a native MCP result and set `output: "mcp"` to pass through image, audio and other MCP content blocks. For one-off calls, `call_tool` returns the native MCP result without launching a sandbox worker.

The TypeScript compiler transpiles the snippet, and a disposable worker runs it within a QuickJS WebAssembly sandbox. The only external capability provided to guest scripts is the gateway's validated tool bridge. Tool calls use the configured credentials in the gateway process. Scripts have no Node.js, host filesystem or direct network API. A script timeout or cancellation can occur after a tool has already performed an action; calls with uncertain outcomes are never retried automatically. Original JSON Schemas are authoritative for validation; TypeScript declarations are a compact approximation for complex JSON Schema features.

## Statistics

```sh
mcp-to-codemode stats
mcp-to-codemode stats --days 7 --model-latency 1.5
mcp-to-codemode stats --json --profile codex-user
npm run benchmark
```

Statistics are local and contain only numeric measurements, method names, server aliases, timestamps and profile identifiers. Payloads, credentials and scripts are not stored. Estimated token counts use four UTF-8 bytes per token; this is a coarse approximation, particularly for binary content and non-English text. The direct baseline uses the sum of actual upstream request/response sizes and durations, assuming serial calls and the configured model latency per agent-facing call. Gateway estimates include discovery and CodeMode script overhead. Negative estimates are retained. The gateway cannot observe actual model inference, provider billing or prompt-cache behavior.

## Development and quality checks

```sh
npm ci
npm run check
npm run lint
npm run coverage
npm run mutation
npm run build
npm run benchmark
npm run test:transport
```

CI checks Biome formatting and linting, TypeScript compilation, Vitest (90% statements, branches, functions and lines), StrykerJS (90% mutation score), Semgrep TypeScript/security-audit rules and Trivy high/critical vulnerabilities, secrets and misconfigurations. The npm tarball is built and smoke-tested in CI.

With Semgrep and Trivy installed locally, run the security gates independently:

```sh
semgrep scan --config p/typescript --config p/security-audit --error --metrics=off src
trivy fs --scanners vuln,secret,misconfig --severity HIGH,CRITICAL --include-dev-deps \
  --skip-dirs node_modules --skip-dirs dist --skip-dirs coverage --skip-dirs reports \
  --skip-dirs .stryker-tmp --exit-code 1 .
```
