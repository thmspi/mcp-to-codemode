import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { configure } from '../src/config-menu.ts';
import { defaultConfigPath, harnessPaths, setup } from '../src/setup.ts';
import { temporary } from './helpers.ts';

function menu(keys: string[], answers: string[] = [], edit = vi.fn<(path: string) => void>()) {
  return {
    write: vi.fn(),
    key: vi.fn(async () => ({ name: keys.shift() ?? 'q' })),
    ask: vi.fn(async () => answers.shift() ?? ''),
    edit,
  };
}

it('displays servers imported from a Kiro user configuration', async () => {
  const root = temporary();
  const options = {
    harness: 'kiro' as const,
    home: join(root, 'home'),
    project: join(root, 'project'),
    state: join(root, 'state'),
    env: {},
  };
  const [source] = harnessPaths('kiro', options.project, options.home, options.env);
  mkdirSync(dirname(source), { recursive: true });
  writeFileSync(
    source,
    JSON.stringify({
      mcpServers: {
        'strands-agents': {
          command: 'uvx',
          args: ['strands-agents-mcp-server'],
          env: { FASTMCP_LOG_LEVEL: 'INFO' },
          disabled: false,
        },
        terraform: {
          command: '/home/user/go/bin/terraform-mcp-server',
          args: ['stdio'],
          disabled: false,
        },
      },
    }),
  );
  expect(setup(options).servers).toEqual(['strands-agents', 'terraform']);
  const io = menu(['q']);
  await configure(defaultConfigPath(options.state, options.project), io);
  expect(io.write.mock.calls.flat().join('')).toContain('[✓] strands-agents');
  expect(io.write.mock.calls.flat().join('')).toContain('[✓] terraform');
});

it('recovers missing Kiro entries into an empty profile without enabling them', async () => {
  const root = temporary();
  const options = {
    harness: 'kiro' as const,
    home: join(root, 'home'),
    project: join(root, 'project'),
    state: join(root, 'state'),
    env: {},
  };
  const [source] = harnessPaths('kiro', options.project, options.home, options.env);
  mkdirSync(dirname(source), { recursive: true });
  writeFileSync(
    source,
    JSON.stringify({
      mcpServers: {
        'strands-agents': {
          command: 'uvx',
          args: ['strands-agents-mcp-server'],
          env: { FASTMCP_LOG_LEVEL: 'INFO' },
        },
        terraform: { command: '/home/user/go/bin/terraform-mcp-server', args: ['stdio'] },
      },
    }),
  );
  setup(options);
  const path = defaultConfigPath(options.state, options.project);
  writeFileSync(path, JSON.stringify({ servers: {} }));
  expect(setup(options).servers).toEqual(['strands-agents', 'terraform']);
  const io = menu(['space', 'q']);
  await configure(path, io);
  const output = io.write.mock.calls.flat().join('');
  expect(output).toContain('[ ] strands-agents');
  expect(output).toContain('[ ] terraform');
  expect(loadConfig(path).servers['strands-agents']).toMatchObject({
    command: 'uvx',
    args: ['strands-agents-mcp-server'],
    env: { FASTMCP_LOG_LEVEL: 'INFO' },
    enabled: true,
  });
  expect(loadConfig(path).servers.terraform.enabled).toBe(false);
  expect(setup(options).servers).toEqual([]);
});

it('guides adding all transports, toggles, navigates, confirms removal and shows the absolute path', async () => {
  const path = join(temporary(), 'nested', 'config.json');
  const io = menu(
    ['space', 'd', 'a', 'a', 'a', 'a', 'down', 'down', 'down', 'space', 'up', 'd', 'd', 'q'],
    [
      '',
      ' local ',
      ' ',
      ' node ',
      '["server.js"]',
      '["TOKEN"]',
      ' remote ',
      ' http ',
      ' https://example.com/mcp ',
      ' TOKEN ',
      'legacy',
      'sse',
      'https://example.com/sse',
      '',
      'n',
      ' Y ',
    ],
  );
  await configure(path, io);
  const config = loadConfig(path);
  expect(config.servers.local).toMatchObject({
    transport: 'stdio',
    command: 'node',
    args: ['server.js'],
    envVars: ['TOKEN'],
    enabled: true,
  });
  expect(config.servers.legacy).toMatchObject({
    transport: 'sse',
    url: 'https://example.com/sse',
    enabled: false,
  });
  expect(config.servers.remote).toBeUndefined();
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(io.write.mock.calls[0]).toEqual(['\x1b[?1049h']);
  expect(io.write.mock.calls.at(-1)).toEqual(['\x1b[?1049l']);
  expect(io.write.mock.calls.filter(([text]) => text === '\x1b[2J\x1b[H')).toHaveLength(
    io.key.mock.calls.length,
  );
  expect(io.write.mock.calls.flat().join('')).toContain(path);
  expect(io.write.mock.calls.flat().join('')).toContain('❯ [ ] legacy');
  expect(io.write.mock.calls.flat().join('')).toContain('No servers configured.');
  expect(io.write.mock.calls.flat()).toContain(`\nServer configuration — ${path}\n\n`);
  expect(io.write.mock.calls.flat()).toContain(
    '\n↑/↓ navigate  Space toggle  A add  D remove  E editor  Q quit\n',
  );
  expect(io.write.mock.calls.flat()).toContain(
    process.platform === 'win32'
      ? 'Notepad: save the file, then close the editor.\n'
      : 'vi: Esc, then :q (exit), :wq (save), or :q! (discard), then Enter.\n',
  );
  expect(io.write.mock.calls.flat()).toContain('  [✓] local\n');
  expect(io.write.mock.calls.flat()).toContain('❯ [✓] remote\n');
  expect(io.ask.mock.calls.flat()).toEqual([
    'Server name (empty cancels): ',
    'Server name (empty cancels): ',
    'Transport [stdio/http/sse] (default stdio): ',
    'Command: ',
    'Arguments (JSON array, default []): ',
    'Forward environment variables (JSON array, default []): ',
    'Server name (empty cancels): ',
    'Transport [stdio/http/sse] (default stdio): ',
    'Server URL: ',
    'Bearer token environment variable (optional): ',
    'Server name (empty cancels): ',
    'Transport [stdio/http/sse] (default stdio): ',
    'Server URL: ',
    'Bearer token environment variable (optional): ',
    'Remove remote? [y/N] ',
    'Remove remote? [y/N] ',
  ]);
});

it('disables inherited servers without changing their parent or losing overrides', async () => {
  const dir = temporary(),
    path = join(dir, 'child.json'),
    parent = join(dir, 'parent.json');
  const contents = JSON.stringify({
    servers: { inherited: { command: 'node' }, override: { command: 'other' } },
  });
  writeFileSync(parent, contents);
  writeFileSync(
    path,
    JSON.stringify({ parent: 'parent.json', servers: { override: { command: 'local' } } }),
  );
  const io = menu(['d', 'down', 'd', 'space', 'q'], ['y', 'y']);
  await configure(path, io);
  expect(loadConfig(path).servers.inherited.enabled).toBe(false);
  expect(loadConfig(path).servers.override).toMatchObject({ command: 'local', enabled: true });
  expect(readFileSync(parent, 'utf8')).toBe(contents);
  expect(io.write.mock.calls.flat().join('')).toContain('inherited (inherited)');
  expect(io.write.mock.calls.flat()).toContain('❯ [ ] inherited\n');
  expect(io.write.mock.calls.flat()).toContain('❯ [ ] override\n');
  expect(io.write.mock.calls.flat().join('')).not.toContain('override (inherited)');
});

it('validates edits and failed additions before changing the persisted configuration', async () => {
  const dir = temporary(),
    path = join(dir, 'config.json');
  const original = '{"servers":{"existing":{"command":"node"}}}';
  writeFileSync(path, original);
  const edit = vi
    .fn<(path: string) => void>()
    .mockImplementationOnce((draft) => {
      expect(readFileSync(draft, 'utf8')).toBe(original);
      writeFileSync(draft, '{"servers":{"invalid":{}}}');
    })
    .mockImplementationOnce((draft) => {
      expect(readFileSync(path, 'utf8')).toBe(original);
      writeFileSync(draft, '{"parent":"config.json"}');
    })
    .mockImplementationOnce((draft) => {
      writeFileSync(
        draft,
        '{"servers":{"valid":{"transport":"http","url":"https://example.com"}}}\n',
      );
    });
  const io = menu(
    ['a', 'a', 'a', 'a', 'e', 'e', 'e', 'q'],
    [
      'existing',
      '',
      'bad',
      'bad',
      '',
      'bad',
      'stdio',
      '',
      '[]',
      '[]',
      '',
      'bad',
      'http',
      'file:///bad',
      '',
      '',
      '',
      '',
    ],
    edit,
  );
  await configure(path, io);
  expect(loadConfig(path).servers.valid.transport).toBe('http');
  expect(readFileSync(path, 'utf8')).toBe(
    '{"servers":{"valid":{"transport":"http","url":"https://example.com"}}}\n',
  );
  expect(io.ask.mock.calls.flat().join('')).toContain('Server already exists');
  expect(io.ask.mock.calls.flat().join('')).toContain('Unknown transport');
  expect(io.ask.mock.calls.flat().join('')).toContain('Configuration inheritance cycle');
});

it('rejects invalid initial files and external changes, and preserves disabled invalid servers', async () => {
  const path = join(temporary(), 'config.json');
  writeFileSync(path, '{"servers":{"disabled":{"enabled":false}}}');
  const io = menu(
    ['space', 'e', 'q'],
    ['', ''],
    vi.fn((draft) => {
      writeFileSync(draft, '{}');
      writeFileSync(path, '{"version":1}');
    }),
  );
  await configure(path, io);
  expect(readFileSync(path, 'utf8')).toBe('{"version":1}');
  expect(io.ask.mock.calls.flat().join('')).toContain('Configuration changed on disk');
  writeFileSync(path, '{"servers":{"bad":{}}}');
  await expect(configure(path, menu([]))).rejects.toThrow();
});

it('keeps new server defaults, trims optional prompts and redraws selections after deletion', async () => {
  const path = join(temporary(), 'config.json');
  const io = menu(
    ['up', 'down', 'x', 'a', 'a', 'a', 'a', 'down', 'space', 'down', 'd', 'q'],
    [
      ' ',
      'one',
      'stdio',
      'node',
      ' ',
      ' ',
      'two',
      'http',
      ' https://example.com ',
      ' TOKEN ',
      'three',
      'sse',
      'https://example.com/sse',
      ' ',
      'y',
    ],
  );
  await configure(path, io);
  const { servers } = loadConfig(path);
  expect(servers.one).toMatchObject({ args: [], envVars: [], enabled: true });
  expect(servers.two).toMatchObject({
    transport: 'http',
    url: 'https://example.com',
    bearerTokenEnvVar: 'TOKEN',
    enabled: false,
  });
  expect(servers.three).toBeUndefined();
  expect(io.write.mock.calls.flat()).toContain('❯ [ ] two\n');
  expect(io.write.mock.calls.flat()).toContain('  [✓] three\n');
  expect(io.edit).not.toHaveBeenCalled();
});

it('edits an absent file and cleans up private drafts, even if the editor deletes them', async () => {
  const path = join(temporary(), 'config.json');
  const edit = vi
    .fn<(draft: string) => void>()
    .mockImplementationOnce((draft) => {
      expect(JSON.parse(readFileSync(draft, 'utf8'))).toEqual({ version: 1, servers: {} });
      if (process.platform !== 'win32') expect(statSync(dirname(draft)).mode & 0o777).toBe(0o700);
      if (process.platform !== 'win32') expect(statSync(draft).mode & 0o777).toBe(0o600);
      unlinkSync(draft);
    })
    .mockImplementationOnce((draft) => {
      expect(existsSync(path)).toBe(false);
      writeFileSync(draft, '{"version":1}');
    });
  const io = menu(['e', 'e', 'q'], [''], edit);
  await configure(path, io);
  expect(readFileSync(path, 'utf8')).toBe('{"version":1}');
  expect(io.ask.mock.calls.flat()).toContain(
    'Error: Editor removed the configuration. Press Enter to continue.',
  );
  expect(io.write.mock.calls.flat()).toContain(
    `Editing a copy of ${path}; close the editor to validate and save.\n`,
  );
  for (const [draft] of edit.mock.calls) expect(existsSync(dirname(draft))).toBe(false);
  writeFileSync(path, '{"unknown":true}');
  await expect(configure(path, menu([]))).rejects.toThrow();
});

it('restores the original terminal screen when reading keys fails', async () => {
  const io = menu([]);
  io.key.mockRejectedValueOnce(new Error('input closed'));
  await expect(configure(join(temporary(), 'config.json'), io)).rejects.toThrow('input closed');
  expect(io.write.mock.calls[0]).toEqual(['\x1b[?1049h']);
  expect(io.write.mock.calls.at(-1)).toEqual(['\x1b[?1049l']);
});

it('leaves configuration unchanged when the editor exits without saving', async () => {
  const path = join(temporary(), 'config.json');
  const io = menu(['e', 'q']);
  await configure(path, io);
  expect(existsSync(path)).toBe(false);
  const original = '{"servers":{"s":{"command":"node"}}}';
  writeFileSync(path, original);
  const existing = menu(['e', 'q']);
  await configure(path, existing);
  expect(readFileSync(path, 'utf8')).toBe(original);
});
