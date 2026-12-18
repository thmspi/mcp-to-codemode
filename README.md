# MCP-to-CodeMode

![MCP-to-CodeMode banner](https://raw.githubusercontent.com/thmspi/mcp-to-codemode/main/assets/BannerReadme.png)

[![npm version](https://img.shields.io/npm/v/@thmspi/mcp-to-codemode)](https://www.npmjs.com/package/@thmspi/mcp-to-codemode) [![Quality gates](https://github.com/thmspi/mcp-to-codemode/actions/workflows/ci.yml/badge.svg)](https://github.com/thmspi/mcp-to-codemode/actions/workflows/ci.yml) [![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/thmspi/mcp-to-codemode/blob/main/LICENSE)

An installable, local MCP gateway that makes tools available as a searchable TypeScript API. Chain calls, process intermediate results and return only the useful output. For a single upstream call, use the gateway's `call_tool` fast path.

## Install

Requires Node.js 22.13+ on macOS or Linux.

```sh
npm install -g @thmspi/mcp-to-codemode
mcp-to-codemode --help
```

Run `npx @thmspi/mcp-to-codemode --help` to try the CLI without a global installation.

## Migrate Codex or Kiro

```sh
mcp-to-codemode setup codex --dry-run
mcp-to-codemode setup codex
mcp-to-codemode setup kiro --dry-run
mcp-to-codemode setup kiro
```

Setup reads the user's MCP configuration and, when present, the selected project's MCP configuration. It imports enabled servers, registers one gateway, preserves configured tool allow/deny lists, and disables the migrated direct entries. The setup report includes the migrated profile paths. Restart or reload the harness after migration.

- Codex uses `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) and `<project>/.codex/config.toml`.
- Kiro uses `~/.kiro/settings/mcp.json` and `<project>/.kiro/settings/mcp.json`.
- `--scope user|project|all` selects the scope (default `all`). `--project PATH` selects the project directory (default current directory).
- `--undo` restores the latest migration for the same harness, scope and project. Setup records exact private backups, detects external edits and refuses an undo that would invalidate a dependent project profile.

The gateway configuration and SQLite metrics are stored in the user's private application config directory (`~/Library/Application Support/mcp-to-codemode` on macOS, `$XDG_CONFIG_HOME/mcp-to-codemode` or `~/.config/mcp-to-codemode` on Linux). Override with `MCP_TO_CODEMODE_HOME`. Codex TOML is serialized during migration; comments/formatting can change, while unrelated configuration values are retained. The backup restores original bytes.

Setup handles user-controlled local MCP settings, including stdio, Streamable HTTP and legacy SSE, environment/static-header authentication, timeouts and tool filters. Explicit unsupported settings abort migration before the harness is changed. Interactive OAuth, managed/plugin MCP servers, Kiro custom agents, and MCP resources/prompts are outside V1. A remote server that requires OAuth without declaring it in the source config will report unavailable until configured with supported credentials. Harness-native tools and permission policies are controlled by the harness. Both gateway execution tools require normal harness approval.

## Manual configuration

Run `mcp-to-codemode config` to manage the gateway's servers interactively, or
use `--config FILE` to choose another gateway configuration. Use the arrow keys
to select a server, Space to enable or disable it, `a` to add via guided prompts,
`d` to remove with confirmation, `e` to open a private editable copy of the JSON
configuration in `$VISUAL`, `$EDITOR` or `vi`, and `q` to quit. In vi, press Esc,
then type `:q` to exit, `:wq` to save and exit, or `:q!` to discard changes,
and press Enter. The menu displays
its absolute configuration path. Valid changes are saved atomically. Removing
an inherited server creates a local disabled override in the child profile.
The menu opens the nearest migrated project profile, then the migrated user profile,
falling back to `config.json` if neither exists. If both Codex and Kiro have
a profile at the same scope, Codex takes precedence. Use `--config FILE` to
open any other profile, including the manual configuration.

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

## Zsh completion

Generate the completion file once in your terminal.

```zsh
mkdir -p ~/.zfunc
mcp-to-codemode completion zsh > ~/.zfunc/_mcp_to_codemode
```

Add these lines to `~/.zshrc`. If you already use `compinit`, add only the `fpath` line before it.

```zsh
fpath=(~/.zfunc $fpath)
autoload -Uz compinit && compinit
```

Restart your shell to complete top-level commands and global flags. Terminal
colors are automatically disabled when redirected or when `NO_COLOR` is set.

## Statistics

```sh
mcp-to-codemode stats
mcp-to-codemode stats --days 7 --model-latency 1.5
mcp-to-codemode stats --json --profile codex-user
npm run benchmark
```

The report counts direct calls, CodeMode executions, calls within CodeMode, and average and largest execution sizes. Round-trip averages use observed upstream bytes and tool execution time plus the selected model latency. Both terminal and JSON reports support date and profile filtering.

Statistics are local and contain only numeric measurements, method names, server aliases, timestamps and profile identifiers. Payloads, credentials and scripts are not stored. Estimated token counts use four UTF-8 bytes per token; this is a coarse approximation, particularly for binary content and non-English text. The direct baseline uses the sum of actual upstream request/response sizes and durations, assuming serial calls and the configured model latency per agent-facing call. Gateway estimates include discovery and CodeMode script overhead. Negative estimates are retained. The gateway cannot observe actual model inference, provider billing or prompt-cache behavior.

## Contributing

Clone the repository, install dependencies, and run the quality checks before opening a pull request. File issues or propose changes at the [GitHub repository](https://github.com/thmspi/mcp-to-codemode).

```sh
npm ci
npm run check
npm run lint
npm run coverage
npm run mutation
npm run build
npm run benchmark
npm run test:transport
npm run test:package
```

CI checks Biome formatting and linting, TypeScript compilation, Vitest (90% statements, branches, functions and lines), StrykerJS (90% mutation score), Semgrep TypeScript/security-audit rules and Trivy high/critical vulnerabilities, secrets and misconfigurations. The npm tarball is built and smoke-tested in CI.

With Semgrep and Trivy installed locally, run the security gates independently:

```sh
semgrep scan --config p/typescript --config p/security-audit --error --metrics=off src
trivy fs --scanners vuln,secret,misconfig --severity HIGH,CRITICAL --include-dev-deps \
  --skip-dirs node_modules --skip-dirs dist --skip-dirs coverage --skip-dirs reports \
  --skip-dirs .stryker-tmp --exit-code 1 .
```

## Releases

See the [changelog](https://github.com/thmspi/mcp-to-codemode/blob/main/CHANGELOG.md) for user-facing changes in each version.

The release workflow runs the quality gates and publishes the verified tarball
when a `v<VERSION>` tag matches `package.json`. Configure npm trusted publishing
for `thmspi/mcp-to-codemode` with the workflow filename `release.yml` in the npm
package settings after the initial release. See the [npm trusted publishing
configuration](https://docs.npmjs.com/trusted-publishers/).

MCP-to-CodeMode is distributed under the [MIT license](https://github.com/thmspi/mcp-to-codemode/blob/main/LICENSE).
