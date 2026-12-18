import {
  memoizePromiseFactory,
  newQuickJSWASMModuleFromVariant,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from 'quickjs-emscripten-core';
import ts from 'typescript';
import type { Limits } from './config.ts';

const getQuickJS = memoizePromiseFactory(() =>
  newQuickJSWASMModuleFromVariant(import('@jitl/quickjs-wasmfile-release-sync')),
);

export type ToolBridge = (server: string, tool: string, args: unknown) => Promise<unknown>;
export interface ScriptResult {
  result: unknown;
  logs: unknown[][];
}
const prelude = `(async () => {
  const logs = [];
  const console = Object.freeze({log: (...args) => logs.push(args)});
  const codemode = new Proxy(Object.create(null), {
    get: (_, server) => new Proxy(Object.create(null), {
      get: (_, tool) => async (args = {}) =>
        JSON.parse(await __mcpBridge(String(server), String(tool), JSON.stringify(args)))
    })
  });
  const result = await (async () => {\n`;
const postlude = `\n  })();
  return JSON.stringify({result: result === undefined ? null : result, logs});
})();`;

export function transpile(code: string): string {
  const result = ts.transpileModule(prelude + code + postlude, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      isolatedModules: true,
    },
    reportDiagnostics: true,
  });
  const diagnostics =
    result.diagnostics?.filter((item) => item.category === ts.DiagnosticCategory.Error) ?? [];
  if (diagnostics.length)
    throw new Error(
      `TypeScript compilation failed: ${diagnostics.map((item) => ts.flattenDiagnosticMessageText(item.messageText, ' ')).join('; ')}`,
    );
  return result.outputText;
}
export async function runEngine(
  code: string,
  limits: Limits,
  bridge: ToolBridge,
): Promise<ScriptResult> {
  if (Buffer.byteLength(code) > limits.maxCodeBytes)
    throw new Error('Code exceeds configured size limit');
  const javascript = transpile(code);
  const quickjs = await getQuickJS();
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(Math.min(limits.memoryBytes, 1024 * 1024));
  let cpu = 0,
    started = performance.now();
  const deadline = started + limits.deadlineMs;
  runtime.setInterruptHandler(
    () => performance.now() >= deadline || cpu + performance.now() - started >= limits.cpuMs,
  );
  const vm = runtime.newContext();
  const pending = new Set<Promise<void>>();
  const deferreds = new Set<QuickJSDeferredPromise>();
  let active = true,
    count = 0;
  let resultHandle: QuickJSHandle | undefined;
  function run<T>(operation: () => T): T {
    started = performance.now();
    try {
      return operation();
    } finally {
      cpu += performance.now() - started;
    }
  }
  try {
    const callback = vm.newFunction('__mcpBridge', (server, tool, args) => {
      const request = vm.newPromise();
      deferreds.add(request);
      const id = ++count;
      const serverName = vm.getString(server),
        toolName = vm.getString(tool),
        raw = vm.getString(args);
      const task = Promise.resolve()
        .then(async () => {
          if (id > limits.maxCalls)
            return {
              isError: true,
              content: [{ type: 'text', text: 'Maximum upstream calls exceeded' }],
            };
          if (Buffer.byteLength(raw) > limits.maxResultBytes)
            throw new Error('Arguments exceed configured size limit');
          return bridge(serverName, toolName, JSON.parse(raw));
        })
        .then(
          (value) => {
            if (!active) return;
            const handle = vm.newString(JSON.stringify(value));
            request.resolve(handle);
            handle.dispose();
          },
          (error) => {
            if (!active) return;
            const handle = vm.newString(
              JSON.stringify({
                isError: true,
                content: [
                  {
                    type: 'text',
                    text: error instanceof Error ? error.message : 'Tool bridge failed',
                  },
                ],
              }),
            );
            request.resolve(handle);
            handle.dispose();
          },
        );
      pending.add(task);
      void task.then(
        () => pending.delete(task),
        () => pending.delete(task),
      );
      return request.handle;
    });
    vm.setProp(vm.global, '__mcpBridge', callback);
    callback.dispose();
    resultHandle = run(() =>
      vm.unwrapResult(vm.evalCode(javascript, 'codemode.js', { type: 'global' })),
    );
    while (true) {
      run(() => vm.unwrapResult(runtime.executePendingJobs()));
      const state = vm.getPromiseState(resultHandle);
      if (state.type === 'fulfilled') {
        const serialized = state.value.consume((value) => vm.getString(value));
        if (Buffer.byteLength(serialized) > limits.maxOutputBytes)
          throw new Error('Final result exceeds output limit');
        return JSON.parse(serialized) as ScriptResult;
      }
      if (state.type === 'rejected')
        throw new Error(
          `Script failed: ${JSON.stringify(state.error.consume((value) => vm.dump(value)))}`,
        );
      if (!pending.size) throw new Error('Script awaits an unresolved promise');
      if (performance.now() >= deadline) throw new Error('Execution deadline exceeded');
      await Promise.race(pending);
    }
  } finally {
    active = false;
    resultHandle?.dispose();
    for (const request of deferreds) if (request.alive) request.dispose();
    vm.dispose();
    runtime.dispose();
  }
}
