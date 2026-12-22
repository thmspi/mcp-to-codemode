# Changelog

## [0.2.1] — 2026-12-22

### Fixed

- Recover compatible Kiro server definitions missing from gateway profiles as disabled entries that can be enabled in the configuration menu.

## [0.2.0] — 2026-12-19

### Added

- Automatic MCP migration for Claude Code, Grok CLI, GitHub Copilot CLI and VS Code Copilot, legacy VS Code, Hermes Agent, OpenClaw, Cursor and Gemini CLI, with dry runs, profile inheritance and transactional undo.
- Native Windows support for Node.js 22.13+, including application state, Notepad, npm shims and CI smoke tests on Node.js 22 and 24.
- README compatibility matrix, migration examples and Mermaid architecture diagram.

## [0.1.1] — 2026-12-19

### Fixed

- Redraw the interactive server menu in a single terminal screen and restore the original screen on exit.
- Show vi exit instructions and leave the configuration untouched if the editor exits without saving.
- Open the nearest migrated project profile or migrated user profile by default so imported servers are visible immediately after setup.
- Include profile paths in migration reports, including when the configuration is already up to date.
- Suppress the Node.js SQLite experimental warning while preserving other warnings.

### Changed

- Update the README banner.

## [0.1.0] — 2026-12-18

### Added

- Local MCP gateway with tool discovery, direct tool calls and sandboxed TypeScript CodeMode execution.
- Migration and undo for Codex and Kiro user and project configurations.
- Interactive server management for stdio, HTTP and SSE transports.
- Local SQLite usage statistics, including observed token and round-trip time estimates, execution sizes and JSON reporting.
- Top-level zsh command and flag completion.
- Public npm package, MIT license, production-only tarball and GitHub Actions trusted publishing.

[0.2.1]: https://github.com/thmspi/mcp-to-codemode/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/thmspi/mcp-to-codemode/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/thmspi/mcp-to-codemode/compare/940832529897ac172c48da681af17d6f44e9cc9c...v0.1.1
[0.1.0]: https://www.npmjs.com/package/@thmspi/mcp-to-codemode/v/0.1.0
