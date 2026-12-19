import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { formatStats, main } from '../src/cli.ts';
import { configure } from '../src/config-menu.ts';
import { Stats } from '../src/stats.ts';
import { paint } from '../src/terminal.ts';
import { temporary } from './helpers.ts';

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), emit: vi.fn(), create: vi.fn() }));
vi.mock('node:child_process', () => ({ spawnSync: mocks.spawn }));
vi.mock('node:readline', () => ({ emitKeypressEvents: mocks.emit, createInterface: mocks.create }));

it('drives the terminal, honors editor priority and restores raw mode', async () => {
  const input = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  });
  const output = { isTTY: true, write: vi.fn() };
  const stdin = vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as never);
  const stdout = vi.spyOn(process, 'stdout', 'get').mockReturnValue(output as never);
  const keys = [
    { name: 'e' },
    { name: 'e' },
    { name: 'e' },
    { name: 'e' },
    { name: 'a' },
    { name: 'c', ctrl: true },
  ];
  input.resume.mockImplementation(() =>
    queueMicrotask(() => input.emit('keypress', '', keys.shift())),
  );
  const rl = Object.assign(new EventEmitter(), {
    question: vi.fn((_question, callback) => callback('')),
    close: vi.fn(),
  });
  mocks.create.mockReturnValue(rl);
  mocks.spawn
    .mockImplementationOnce(() => {
      delete process.env.VISUAL;
      return { status: 0 };
    })
    .mockImplementationOnce(() => {
      delete process.env.EDITOR;
      return { status: 0 };
    })
    .mockReturnValueOnce({ status: 1 })
    .mockReturnValueOnce({ error: new Error('editor missing') });
  vi.stubEnv('VISUAL', '"/path with spaces/editor" --wait');
  vi.stubEnv('EDITOR', 'nano');
  vi.stubEnv('NO_COLOR', undefined);
  try {
    expect(paint('green', 'hello')).toBe('\x1b[32mhello\x1b[39m');
    const report = new Stats(join(temporary(), 'stats.sqlite')).report();
    const formatted = formatStats(report);
    expect(formatted).toContain('\x1b[1mMCP-to-CodeMode statistics\x1b[22m');
    expect(formatted).toContain('\x1b[1m\x1b[32mEstimated round trips saved');
    expect(formatted).toContain('\x1b[90m(~0 tokens per tool round trip)\x1b[39m');
    expect(formatted).toContain('\x1b[90m(~0.00s per tool round trip)\x1b[39m');
    vi.stubEnv('NO_COLOR', '');
    expect(paint('green', 'hello')).toBe('hello');
    await configure(join(temporary(), 'config.json'));
    expect(mocks.emit).toHaveBeenCalledWith(input);
    expect(mocks.spawn).toHaveBeenNthCalledWith(
      1,
      '/path with spaces/editor',
      ['--wait', expect.stringContaining('config.json')],
      { stdio: 'inherit' },
    );
    expect(mocks.spawn).toHaveBeenNthCalledWith(
      2,
      'nano',
      [expect.stringContaining('config.json')],
      { stdio: 'inherit' },
    );
    expect(mocks.spawn).toHaveBeenNthCalledWith(
      3,
      process.platform === 'win32' ? 'notepad.exe' : 'vi',
      [expect.stringContaining('config.json')],
      {
        stdio: 'inherit',
      },
    );
    expect(rl.question.mock.calls.flat().join('')).toContain('Editor exited unsuccessfully');
    expect(rl.question.mock.calls.flat().join('')).toContain('editor missing');
    expect(rl.close).toHaveBeenCalledTimes(3);
    expect(input.setRawMode.mock.calls.flat()).toEqual([
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
      true,
      false,
    ]);
    expect(input.pause).toHaveBeenCalledTimes(9);
    expect(output.write.mock.calls.flat().join('')).toContain('Editing a copy');
    expect(output.write.mock.calls.filter(([text]) => text === '\x1b[?1049h')).toHaveLength(5);
    expect(output.write.mock.calls.filter(([text]) => text === '\x1b[?1049l')).toHaveLength(5);
    expect(output.write.mock.calls.filter(([text]) => text === '\x1b[2J\x1b[H')).toHaveLength(6);
    input.isTTY = false;
    await expect(configure(join(temporary(), 'config.json'))).rejects.toThrow(
      'interactive terminal',
    );
    input.isTTY = true;
    output.isTTY = false;
    vi.stubEnv('NO_COLOR', undefined);
    expect(paint('green', 'hello')).toBe('hello');
    await expect(configure(join(temporary(), 'config.json'))).rejects.toThrow(
      'interactive terminal',
    );
    output.isTTY = true;
    const explicit = join(temporary(), 'custom.json');
    keys.push({ name: 'q' }, { name: 'q' });
    expect(await main(['config', '--config', explicit])).toBe(0);
    expect(output.write.mock.calls.flat().join('')).toContain(explicit);
    const state = temporary();
    vi.stubEnv('MCP_TO_CODEMODE_HOME', state);
    expect(await main(['config'])).toBe(0);
    expect(output.write.mock.calls.flat().join('')).toContain(join(state, 'config.json'));
    const profileDir = join(state, 'profiles');
    mkdirSync(profileDir);
    const profile = join(profileDir, 'codex-user.json');
    writeFileSync(
      profile,
      JSON.stringify({
        servers: { strands: { command: 'uvx' }, terraform: { command: 'docker' } },
      }),
    );
    keys.push({ name: 'down' }, { name: 'q' });
    expect(await main(['config'])).toBe(0);
    expect(output.write.mock.calls.flat().join('')).toContain(profile);
    expect(output.write.mock.calls.flat()).toContain('❯ \x1b[32m[✓]\x1b[39m terraform\n');
  } finally {
    stdin.mockRestore();
    stdout.mockRestore();
    vi.unstubAllEnvs();
  }
});
