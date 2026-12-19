import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({ writes: [] as string[], failRename: false }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    fchmodSync: vi.fn((fd: number, mode: import('node:fs').Mode) => {
      mock.writes.push(`fchmod:${mode}`);
      return fs.fchmodSync(fd, mode);
    }),
    fsyncSync: vi.fn((fd: number) => {
      mock.writes.push('sync');
      return fs.fsyncSync(fd);
    }),
    closeSync: vi.fn((fd: number) => {
      mock.writes.push('close');
      return fs.closeSync(fd);
    }),
    renameSync: vi.fn((from: import('node:fs').PathLike, to: import('node:fs').PathLike) => {
      mock.writes.push('rename');
      if (mock.failRename) throw new Error('simulated replacement failure');
      return fs.renameSync(from, to);
    }),
    unlinkSync: vi.fn((path: import('node:fs').PathLike) => {
      mock.writes.push('unlink');
      return fs.unlinkSync(path);
    }),
    chmodSync: vi.fn((path: import('node:fs').PathLike, mode: import('node:fs').Mode) => {
      mock.writes.push('chmod');
      return fs.chmodSync(path, mode);
    }),
  };
});

import { readdirSync, readFileSync } from 'node:fs';
import { atomicWrite, privateDirectory, readOptional, ServerSchema } from '../src/config.ts';
import { temporary } from './helpers.ts';

it('syncs and closes private files before replacement and removes partial writes', () => {
  const directory = temporary(),
    path = join(directory, 'config.json');
  mock.writes.length = 0;
  privateDirectory(directory);
  expect(mock.writes).toEqual(process.platform === 'win32' ? [] : ['chmod']);
  mock.writes.length = 0;
  atomicWrite(path, 'first');
  expect(mock.writes).toEqual([
    ...(process.platform === 'win32' ? [] : ['fchmod:384']),
    'sync',
    'close',
    'rename',
  ]);
  expect(readFileSync(path, 'utf8')).toBe('first');
  mock.writes.length = 0;
  mock.failRename = true;
  try {
    expect(() => atomicWrite(path, 'second')).toThrow('simulated replacement failure');
    expect(mock.writes).toEqual([
      ...(process.platform === 'win32' ? [] : ['fchmod:384']),
      'sync',
      'close',
      'rename',
      'unlink',
    ]);
    expect(readFileSync(path, 'utf8')).toBe('first');
    expect(readdirSync(directory)).toEqual(['config.json']);
  } finally {
    mock.failRename = false;
  }
  expect(() => readOptional(directory)).toThrow();
});
it('reports actionable transport validation errors', () => {
  const stdio = ServerSchema.safeParse({ command: 'node', url: 'https://example.com' });
  const http = ServerSchema.safeParse({ transport: 'http', url: 'ftp://example.com' });
  expect(stdio.success).toBe(false);
  expect(http.success).toBe(false);
  if (stdio.success || http.success) throw new Error('Expected invalid schemas');
  expect(stdio.error.issues[0]).toMatchObject({
    code: 'custom',
    message: 'Stdio requires a command and cannot use HTTP settings',
  });
  expect(http.error.issues[0]).toMatchObject({
    code: 'custom',
    message: 'HTTP/SSE requires an HTTP(S) URL without embedded credentials or command settings',
  });
});

it('skips POSIX permission operations when running on Windows', () => {
  const directory = temporary(),
    path = join(directory, 'config.json');
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    mock.writes.length = 0;
    privateDirectory(directory);
    expect(mock.writes).toEqual([]);
    atomicWrite(path, '{}');
    expect(mock.writes).toEqual(['sync', 'close', 'rename']);
    expect(readFileSync(path, 'utf8')).toBe('{}');
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
  }
});
