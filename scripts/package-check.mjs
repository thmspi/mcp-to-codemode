import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const npm = process.env.npm_execpath;
const runNpm = (args, options) =>
  npm
    ? execFileSync(process.execPath, [npm, ...args], options)
    : execFileSync('npm', args, options);
const [pack] = JSON.parse(runNpm(['pack', '--json'], { encoding: 'utf8' }));
const paths = pack.files.map(({ path }) => path);
for (const path of paths) {
  assert.match(path, /^(README\.md|LICENSE|package\.json|dist\/[^/]+\.js)$/);
}
for (const path of [
  'README.md',
  'LICENSE',
  'package.json',
  'dist/cli.js',
  'dist/sandbox-worker.js',
]) {
  assert.ok(paths.includes(path), `Missing ${path}`);
}
const tarball = resolve(pack.filename);
const directory = mkdtempSync(join(tmpdir(), 'm2c package space-'));
try {
  runNpm(
    [
      'install',
      '--prefix',
      directory,
      '--omit=dev',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      tarball,
    ],
    { stdio: 'inherit' },
  );
  const cli = join(directory, 'node_modules', '.bin', 'mcp-to-codemode');
  const codexHome = join(directory, 'agent config');
  mkdirSync(codexHome);
  const codexConfig = join(codexHome, 'config.toml');
  const original = '[mcp_servers.local]\ncommand="node"\n';
  writeFileSync(codexConfig, original);
  const env = {
    ...process.env,
    MCP_TO_CODEMODE_HOME: join(directory, 'state'),
    CODEX_HOME: codexHome,
  };
  const runCli = (args) => {
    const result =
      process.platform === 'win32'
        ? spawnSync(
            process.env.ComSpec ?? 'cmd.exe',
            ['/d', '/s', '/c', `""${cli}.cmd" ${args.join(' ')}"`],
            { encoding: 'utf8', env, windowsVerbatimArguments: true },
          )
        : spawnSync(cli, args, { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /SQLite is an experimental feature/);
    return result.stdout;
  };
  assert.equal(runCli(['--version']).trim(), pack.version);
  assert.match(runCli(['completion', 'zsh']), /^#compdef mcp-to-codemode/);
  assert.equal(
    JSON.parse(runCli(['setup', 'codex', '--scope', 'user', '--dry-run'])).action,
    'preview',
  );
  assert.equal(readFileSync(codexConfig, 'utf8'), original);
  assert.equal(JSON.parse(runCli(['setup', 'codex', '--scope', 'user'])).action, 'migrated');
  assert.equal(
    JSON.parse(runCli(['setup', 'codex', '--scope', 'user', '--undo'])).action,
    'undone',
  );
  assert.equal(readFileSync(codexConfig, 'utf8'), original);
  const stats = JSON.parse(runCli(['stats', '--json']));
  assert.equal(stats.codeModeExecutions, 0);
  const installed = join(directory, 'node_modules', pack.name, 'dist');
  const { runSandbox } = await import(pathToFileURL(join(installed, 'sandbox.js')).href);
  const { LimitsSchema } = await import(pathToFileURL(join(installed, 'config.js')).href);
  assert.deepEqual(
    await runSandbox('const n: number = 21; return n * 2;', LimitsSchema.parse({}), async () => {
      throw new Error('Unexpected tool call');
    }),
    { result: 42, logs: [] },
  );
  console.log(`Verified ${pack.filename} (${pack.size} bytes, ${paths.length} files)`);
} finally {
  rmSync(directory, { recursive: true, force: true });
}
