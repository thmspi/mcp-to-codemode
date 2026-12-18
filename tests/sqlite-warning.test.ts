import { expect, it, vi } from 'vitest';

const warning = 'SQLite is an experimental feature and might change at any time';
const fail = vi.hoisted(() => ({ value: false }));
vi.mock('node:module', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:module')>();
  return {
    ...real,
    createRequire: (url: string) => {
      const require = real.createRequire(url);
      return (name: string) => {
        if (name === 'node:sqlite') {
          process.emitWarning(
            'SQLite is an experimental feature and might change at any time',
            'ExperimentalWarning',
          );
          process.emitWarning('Other experiment', 'ExperimentalWarning');
          process.emitWarning(
            'SQLite is an experimental feature and might change at any time',
            'Warning',
          );
          if (fail.value) throw new Error('SQLite unavailable');
        }
        return require(name);
      };
    },
  };
});

it('suppresses only the SQLite experimental warning and restores the original emitter', async () => {
  const emit = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
  try {
    await import('../src/stats.ts');
    expect(process.emitWarning).toBe(emit);
    expect(emit.mock.calls).toEqual([
      ['Other experiment', 'ExperimentalWarning'],
      [warning, 'Warning'],
    ]);
    vi.resetModules();
    fail.value = true;
    await expect(import('../src/stats.ts')).rejects.toThrow('SQLite unavailable');
    expect(process.emitWarning).toBe(emit);
  } finally {
    fail.value = false;
    emit.mockRestore();
  }
});
