import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface, emitKeypressEvents } from 'node:readline';
import { atomicWrite, ConfigSchema, loadConfig, readOptional, ServerSchema } from './config.ts';
import { paint } from './terminal.ts';

const enterScreen = '\x1b[?1049h';
const leaveScreen = '\x1b[?1049l';
const redrawScreen = '\x1b[2J\x1b[H';

type RawConfig = { parent?: string; servers?: Record<string, unknown> };
type Key = { name?: string; ctrl?: boolean };
interface MenuIO {
  write(text: string): void;
  key(): Promise<Key>;
  ask(question: string): Promise<string>;
  edit(path: string): void;
}

function terminal(): MenuIO {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error('Config menu requires an interactive terminal');
  const input = process.stdin;
  emitKeypressEvents(input);
  return {
    write: (text) => process.stdout.write(text),
    async key() {
      input.setRawMode(true);
      try {
        return await new Promise<Key>((resolve) => {
          input.once('keypress', (_str, key) => resolve(key));
          input.resume();
        });
      } finally {
        input.setRawMode(false);
        input.pause();
      }
    },
    async ask(question) {
      const rl = createInterface({ input, output: process.stdout });
      try {
        return await new Promise<string>((resolve, reject) => {
          rl.once('close', () => reject(new Error('Input cancelled')));
          rl.question(question, resolve);
        });
      } finally {
        rl.close();
        input.pause();
      }
    },
    edit(path) {
      const editor =
        process.env.VISUAL ||
        process.env.EDITOR ||
        (process.platform === 'win32' ? 'notepad.exe' : 'vi');
      const [command, ...args] = (editor.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map(
        (part) => part.replace(/^["']|["']$/g, ''),
      );
      if (!command) throw new Error('Editor command is empty');
      process.stdout.write(leaveScreen);
      try {
        const result = spawnSync(command, [...args, path], { stdio: 'inherit' });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error('Editor exited unsuccessfully');
      } finally {
        process.stdout.write(enterScreen);
      }
    },
  };
}

function parseConfig(contents: string): RawConfig {
  const raw = JSON.parse(contents.replace(/^\uFEFF/, ''));
  ConfigSchema.parse(raw);
  return raw;
}

async function addServer(io: MenuIO, servers: Record<string, unknown>) {
  const name = (await io.ask('Server name (empty cancels): ')).trim();
  if (!name) return;
  if (Object.hasOwn(servers, name)) throw new Error('Server already exists');
  const transport =
    (await io.ask('Transport [stdio/http/sse] (default stdio): ')).trim() || 'stdio';
  if (!['stdio', 'http', 'sse'].includes(transport)) throw new Error('Unknown transport');
  const server =
    transport === 'stdio'
      ? {
          transport,
          command: (await io.ask('Command: ')).trim(),
          args: JSON.parse((await io.ask('Arguments (JSON array, default []): ')).trim() || '[]'),
          envVars: JSON.parse(
            (await io.ask('Forward environment variables (JSON array, default []): ')).trim() ||
              '[]',
          ),
        }
      : {
          transport,
          url: (await io.ask('Server URL: ')).trim(),
          bearerTokenEnvVar:
            (await io.ask('Bearer token environment variable (optional): ')).trim() || undefined,
        };
  return { name, server };
}

export async function configure(file: string, io: MenuIO = terminal()): Promise<void> {
  const path = resolve(file);
  let saved = readOptional(path);
  let raw = parseConfig(saved?.toString('utf8') ?? '{"version":1,"servers":{}}');
  const inherited = (config: RawConfig) =>
    config.parent ? loadConfig(resolve(dirname(path), config.parent), new Set([path])).servers : {};
  let parent = inherited(raw);
  const save = (next: RawConfig, contents = `${JSON.stringify(next, null, 2)}\n`) => {
    ConfigSchema.parse(next);
    const nextParent = inherited(next);
    const current = readOptional(path);
    if (current?.toString('utf8') !== saved?.toString('utf8'))
      throw new Error('Configuration changed on disk; reopen the menu');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    atomicWrite(path, contents);
    saved = Buffer.from(contents);
    raw = next;
    parent = nextParent;
  };
  let selected = 0;
  io.write(enterScreen);
  try {
    while (true) {
      io.write(redrawScreen);
      const servers = { ...parent, ...raw.servers };
      const entries = Object.entries(servers);
      selected = Math.max(0, Math.min(selected, entries.length - 1));
      io.write(`\n${paint('bold', 'Server configuration')} — ${path}\n\n`);
      if (!entries.length) io.write('No servers configured.\n');
      for (const [index, [name, server]] of entries.entries()) {
        const enabled = ServerSchema.parse(server).enabled;
        const status = enabled ? paint('green', '[✓]') : paint('red', '[ ]');
        io.write(
          `${index === selected ? '❯' : ' '} ${status} ${name}${Object.hasOwn(parent, name) && !Object.hasOwn(raw.servers ?? {}, name) ? ' (inherited)' : ''}\n`,
        );
      }
      io.write('\n↑/↓ navigate  Space toggle  A add  D remove  E editor  Q quit\n');
      io.write(
        process.platform === 'win32'
          ? 'Notepad: save the file, then close the editor.\n'
          : 'vi: Esc, then :q (exit), :wq (save), or :q! (discard), then Enter.\n',
      );
      const key = await io.key();
      if (key.name === 'q' || (key.ctrl && key.name === 'c')) break;
      if (key.name === 'up') selected = Math.max(0, selected - 1);
      if (key.name === 'down') selected = Math.min(entries.length - 1, selected + 1);
      const entry = entries[selected];
      try {
        if (key.name === 'space' && entry) {
          const [name, value] = entry;
          const server = ServerSchema.parse(value);
          save({
            ...raw,
            servers: { ...raw.servers, [name]: { ...server, enabled: !server.enabled } },
          });
        } else if (key.name === 'a') {
          const added = await addServer(io, servers);
          if (added) save({ ...raw, servers: { ...raw.servers, [added.name]: added.server } });
        } else if (key.name === 'd' && entry) {
          const [name, value] = entry;
          if ((await io.ask(`Remove ${name}? [y/N] `)).trim().toLowerCase() !== 'y') continue;
          const nextServers = { ...raw.servers };
          if (Object.hasOwn(parent, name))
            nextServers[name] = { ...ServerSchema.parse(value), enabled: false };
          else delete nextServers[name];
          save({ ...raw, servers: nextServers });
        } else if (key.name === 'e') {
          // Edit a private copy so invalid or cancelled edits never replace the live configuration.
          const directory = mkdtempSync(join(tmpdir(), 'm2c-config-'));
          try {
            const draft = join(directory, basename(path));
            const initial = saved?.toString('utf8') ?? `${JSON.stringify(raw, null, 2)}\n`;
            atomicWrite(draft, initial);
            io.write(`Editing a copy of ${path}; close the editor to validate and save.\n`);
            io.edit(draft);
            const contents = readOptional(draft)?.toString('utf8');
            if (contents === undefined) throw new Error('Editor removed the configuration');
            if (contents !== initial) save(parseConfig(contents), contents);
          } finally {
            rmSync(directory, { recursive: true, force: true });
          }
        }
      } catch (error) {
        await io.ask(
          `Error: ${error instanceof Error ? error.message : String(error)}. Press Enter to continue.`,
        );
      }
    }
  } finally {
    io.write(leaveScreen);
  }
}
