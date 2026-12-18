import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { configure } from '../src/config-menu.ts';
import { temporary } from './helpers.ts';

function menu(keys: string[], answers: string[] = [], edit = vi.fn<(path: string) => void>()) {
  return {
    write: vi.fn(),
    key: vi.fn(async () => ({ name: keys.shift() ?? 'q' })),
    ask: vi.fn(async () => answers.shift() ?? ''),
    edit,
  };
}

it('guides adding all transports, toggles, navigates, confirms removal and shows the absolute path', async () => {
  const path = join(temporary(), 'nested', 'config.json');
  const io = menu(
    ['space', 'd', 'a', 'a', 'a', 'a', 'down', 'down', 'down', 'space', 'up', 'd', 'd', 'q'],
    [
      '',
      'local',
      '',
      'node',
      '["server.js"]',
      '["TOKEN"]',
      'remote',
      'http',
      'https://example.com/mcp',
      'TOKEN',
      'legacy',
      'sse',
      'https://example.com/sse',
      '',
      'n',
      'Y',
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
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(io.write.mock.calls.flat().join('')).toContain(path);
  expect(io.write.mock.calls.flat().join('')).toContain('❯ [ ] legacy');
  expect(io.write.mock.calls.flat().join('')).toContain('No servers configured.');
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
