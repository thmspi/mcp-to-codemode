import { expect, it, vi } from 'vitest';
import { LimitsSchema } from '../src/config.ts';

const mocks = vi.hoisted(() => ({
  workers: [] as {
    emit: (event: string, ...args: unknown[]) => boolean;
    postMessage: ReturnType<typeof vi.fn>;
    terminate: ReturnType<typeof vi.fn>;
    url: URL;
    options: Record<string, unknown>;
  }[],
}));
vi.mock('node:worker_threads', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    Worker: class extends EventEmitter {
      postMessage = vi.fn();
      terminate = vi.fn(async () => 0);
      constructor(
        readonly url: URL,
        readonly options: Record<string, unknown>,
      ) {
        super();
        mocks.workers.push(this);
      }
    },
  };
});

import { runSandbox } from '../src/sandbox.ts';

const limits = LimitsSchema.parse({ deadlineMs: 100 });
function latest() {
  const worker = mocks.workers.at(-1);
  if (!worker) throw new Error('No worker');
  return worker;
}
it('creates a bounded isolated worker and relays validated host responses', async () => {
  const bridge = vi.fn(async () => ({ isError: false, content: [] }));
  const result = runSandbox('return 1', limits, bridge);
  const worker = latest();
  expect(worker.url.pathname.endsWith('/sandbox-worker.ts')).toBe(true);
  expect(worker.options).toEqual({
    workerData: { code: 'return 1', limits },
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 128 },
  });
  worker.emit('message', { type: 'call', id: 7, server: 'a', tool: 'b', args: { n: 1 } });
  await vi.waitFor(() =>
    expect(worker.postMessage).toHaveBeenCalledWith({
      id: 7,
      result: { isError: false, content: [] },
    }),
  );
  expect(bridge).toHaveBeenCalledWith('a', 'b', { n: 1 });
  worker.emit('message', { type: 'result', value: { result: 1, logs: [] } });
  expect(await result).toEqual({ result: 1, logs: [] });
  expect(worker.terminate).toHaveBeenCalledTimes(1);
});
it('terminates on worker errors and reports failed bridge calls', async () => {
  const result = runSandbox(
    'return 1',
    { ...limits, deadlineMs: 1000 },
    vi.fn(async () => {
      throw new Error('fail');
    }),
  );
  let worker = latest();
  worker.emit('message', { type: 'call', id: 1, server: 'a', tool: 'b', args: {} });
  await vi.waitFor(() =>
    expect(worker.postMessage).toHaveBeenCalledWith({
      id: 1,
      result: { isError: true, content: [{ type: 'text', text: 'Tool call failed' }] },
    }),
  );
  worker.emit('message', { type: 'error', message: 'script error' });
  await expect(result).rejects.toThrow('script error');
  const exited = runSandbox('return 1', limits, vi.fn());
  worker = latest();
  worker.emit('exit', 7);
  await expect(exited).rejects.toThrow('Sandbox worker exited (7)');
  const failed = runSandbox('return 1', limits, vi.fn());
  worker = latest();
  worker.emit('error', new Error('worker problem'));
  await expect(failed).rejects.toThrow('worker problem');
  await expect(runSandbox('return 1', { ...limits, deadlineMs: 5 }, vi.fn())).rejects.toThrow(
    'Execution deadline exceeded',
  );
  expect(latest().terminate).toHaveBeenCalledTimes(1);
});
it('aborts in-flight work and ignores bridge results after termination', async () => {
  let resolve!: (value: unknown) => void;
  const bridge = vi.fn(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  const controller = new AbortController();
  const result = runSandbox('return 1', limits, bridge, controller.signal);
  const worker = latest();
  worker.emit('message', { type: 'call', id: 1, server: 'a', tool: 'b', args: {} });
  controller.abort();
  await expect(result).rejects.toThrow('Execution cancelled');
  resolve('late');
  await Promise.resolve();
  expect(worker.postMessage).not.toHaveBeenCalled();
  expect(worker.terminate).toHaveBeenCalledTimes(1);
});
