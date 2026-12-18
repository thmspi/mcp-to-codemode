import { Worker } from 'node:worker_threads';
import type { Limits } from './config.ts';
import type { ScriptResult, ToolBridge } from './engine.ts';

export type SandboxRunner = (
  code: string,
  limits: Limits,
  bridge: ToolBridge,
  signal?: AbortSignal,
) => Promise<ScriptResult>;
export const runSandbox: SandboxRunner = async (code, limits, bridge, signal) => {
  const worker = new Worker(
    new URL(
      import.meta.url.endsWith('.ts') ? './sandbox-worker.ts' : './sandbox-worker.js',
      import.meta.url,
    ),
    {
      workerData: { code, limits },
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    },
  );
  let active = true;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let aborted: (() => void) | undefined;
  try {
    return await new Promise<ScriptResult>((resolve, reject) => {
      timeout = setTimeout(
        () => reject(new Error('Execution deadline exceeded')),
        limits.deadlineMs,
      );
      aborted = () => reject(new Error('Execution cancelled'));
      signal?.addEventListener('abort', aborted, { once: true });
      if (signal?.aborted) aborted();
      worker.on('error', reject);
      worker.on('exit', (code) => reject(new Error(`Sandbox worker exited (${code})`)));
      worker.on('message', (message) => {
        if (message.type === 'result') resolve(message.value);
        else if (message.type === 'error') reject(new Error(message.message));
        else if (message.type === 'call') {
          void bridge(message.server, message.tool, message.args).then(
            (result) => {
              if (active) worker.postMessage({ id: message.id, result });
            },
            () => {
              if (active)
                worker.postMessage({
                  id: message.id,
                  result: { isError: true, content: [{ type: 'text', text: 'Tool call failed' }] },
                });
            },
          );
        }
      });
    });
  } finally {
    active = false;
    clearTimeout(timeout);
    if (aborted) signal?.removeEventListener('abort', aborted);
    await worker.terminate();
  }
};
