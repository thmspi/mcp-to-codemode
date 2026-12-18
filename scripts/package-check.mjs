import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [pack] = JSON.parse(execFileSync('npm', ['pack', '--json'], { encoding: 'utf8' }));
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
const directory = mkdtempSync(join(tmpdir(), 'm2c-package-'));
try {
  execFileSync(
    'npm',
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
  const env = { ...process.env, MCP_TO_CODEMODE_HOME: join(directory, 'state') };
  const runCli = (args) => {
    const result = spawnSync(cli, args, { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /SQLite is an experimental feature/);
    return result.stdout;
  };
  assert.equal(runCli(['--version']).trim(), pack.version);
  assert.match(runCli(['completion', 'zsh']), /^#compdef mcp-to-codemode/);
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
