import { type MessagePort, parentPort, workerData } from 'node:worker_threads';
import type { Limits } from './config.ts';
import { runEngine } from './engine.ts';

export async function serveWorker(port: MessagePort, code: string, limits: Limits): Promise<void> {
  const requests = new Map<number, (result: unknown) => void>();
  let nextId = 0;
  port.on('message', ({ id, result }: { id: number; result: unknown }) => {
    const resolve = requests.get(id);
    requests.delete(id);
    resolve?.(result);
  });
  try {
    const value = await runEngine(
      code,
      limits,
      (server, tool, args) =>
        new Promise((resolve) => {
          const id = ++nextId;
          requests.set(id, resolve);
          port.postMessage({ type: 'call', id, server, tool, args });
        }),
    );
    port.postMessage({ type: 'result', value });
  } catch (error) {
    port.postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    port.close();
  }
}

if (parentPort && typeof workerData?.code === 'string') {
  const { code, limits } = workerData as { code: string; limits: Limits };
  await serveWorker(parentPort, code, limits);
}
