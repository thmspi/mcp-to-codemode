import { expect, it, vi } from 'vitest';

const spy = vi.hoisted(() => ({
  memory: vi.fn(),
  stack: vi.fn(),
  interrupt: vi.fn(),
  eval: vi.fn(),
  disposeContext: vi.fn(),
  disposeRuntime: vi.fn(),
  compiler: vi.fn(),
  disposeResult: vi.fn(),
  disposeString: vi.fn(),
}));
vi.mock('quickjs-emscripten-core', async (importOriginal) => {
  const real = await importOriginal<typeof import('quickjs-emscripten-core')>();
  return {
    ...real,
    newQuickJSWASMModuleFromVariant: async (
      ...args: Parameters<typeof real.newQuickJSWASMModuleFromVariant>
    ) => {
      const module = await real.newQuickJSWASMModuleFromVariant(...args);
      return new Proxy(module, {
        get(target, key) {
          if (key !== 'newRuntime') return Reflect.get(target, key);
          return () => {
            const runtime = target.newRuntime();
            const memory = runtime.setMemoryLimit.bind(runtime),
              stack = runtime.setMaxStackSize.bind(runtime),
              interrupt = runtime.setInterruptHandler.bind(runtime),
              newContext = runtime.newContext.bind(runtime),
              dispose = runtime.dispose.bind(runtime);
            runtime.setMemoryLimit = (value) => {
              spy.memory(value);
              memory(value);
            };
            runtime.setMaxStackSize = (value) => {
              spy.stack(value);
              stack(value);
            };
            runtime.setInterruptHandler = (handler) => {
              spy.interrupt(handler);
              interrupt(handler);
            };
            runtime.dispose = () => {
              spy.disposeRuntime();
              dispose();
            };
            runtime.newContext = (options) => {
              const vm = newContext(options),
                evaluate = vm.evalCode.bind(vm),
                newString = vm.newString.bind(vm),
                close = vm.dispose.bind(vm);
              vm.evalCode = (...args) => {
                spy.eval(...args.slice(1));
                const result = evaluate(...args);
                if (result.value) {
                  const handle = result.value,
                    original = handle.dispose.bind(handle);
                  handle.dispose = () => {
                    spy.disposeResult();
                    original();
                  };
                }
                return result;
              };
              vm.newString = (value) => {
                const handle = newString(value),
                  original = handle.dispose.bind(handle);
                handle.dispose = () => {
                  spy.disposeString(value);
                  original();
                };
                return handle;
              };
              vm.dispose = () => {
                spy.disposeContext();
                close();
              };
              return vm;
            };
            return runtime;
          };
        },
      });
    },
  };
});
vi.mock('typescript', async (importOriginal) => {
  const real = await importOriginal<typeof import('typescript')>();
  return {
    ...real,
    default: {
      ...real.default,
      transpileModule: (...args: Parameters<typeof real.transpileModule>) => {
        spy.compiler(args[1]);
        return real.transpileModule(...args);
      },
    },
  };
});

import ts from 'typescript';
import { LimitsSchema } from '../src/config.ts';
import { runEngine, transpile } from '../src/engine.ts';

it('enforces explicit VM memory, stack, CPU and compiler settings and always disposes resources', async () => {
  const limits = LimitsSchema.parse({ memoryBytes: 4096 * 1024, cpuMs: 1000, deadlineMs: 5000 });
  expect(await runEngine('return 42', limits, vi.fn())).toEqual({ result: 42, logs: [] });
  expect(spy.compiler).toHaveBeenLastCalledWith({
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      isolatedModules: true,
    },
    reportDiagnostics: true,
  });
  expect(spy.memory).toHaveBeenLastCalledWith(limits.memoryBytes);
  expect(spy.stack).toHaveBeenLastCalledWith(1024 * 1024);
  expect(spy.interrupt).toHaveBeenCalledWith(expect.any(Function));
  expect(spy.eval).toHaveBeenLastCalledWith('codemode.js', { type: 'global' });
  expect(spy.disposeContext).toHaveBeenCalledTimes(1);
  expect(spy.disposeRuntime).toHaveBeenCalledTimes(1);
  await expect(runEngine('return "x".repeat(100000000)', limits, vi.fn())).rejects.toThrow();
  expect(spy.disposeContext).toHaveBeenCalledTimes(2);
  expect(spy.disposeRuntime).toHaveBeenCalledTimes(2);
  expect(() => transpile('const foo: =')).toThrow('TypeScript compilation failed:');
});

it('disposes result handles and bridge values on success and failure', async () => {
  spy.disposeResult.mockClear();
  spy.disposeString.mockClear();
  const limits = LimitsSchema.parse({ maxResultBytes: 2 });
  expect(
    (
      await runEngine(
        'return await codemode.s.t({})',
        limits,
        vi.fn(async () => ({ value: 1 })),
      )
    ).result,
  ).toEqual({ value: 1 });
  expect(spy.disposeResult).toHaveBeenCalledTimes(1);
  expect(spy.disposeString).toHaveBeenCalledWith(JSON.stringify({ value: 1 }));
  expect(
    (
      await runEngine(
        'return await codemode.s.t({})',
        limits,
        vi.fn(async () => {
          throw 'fixture';
        }),
      )
    ).result,
  ).toEqual({ isError: true, content: [{ type: 'text', text: 'Tool bridge failed' }] });
  expect(spy.disposeResult).toHaveBeenCalledTimes(2);
  expect(spy.disposeString).toHaveBeenCalledWith(
    JSON.stringify({ isError: true, content: [{ type: 'text', text: 'Tool bridge failed' }] }),
  );
});
