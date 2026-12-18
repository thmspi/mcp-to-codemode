import { expect, it, vi } from 'vitest';
import { LimitsSchema } from '../src/config.ts';
import { runEngine, transpile } from '../src/engine.ts';
import { runSandbox } from '../src/sandbox.ts';

const limits = LimitsSchema.parse({ deadlineMs: 5000, cpuMs: 200 });
it('runs actual TypeScript, dependent calls, filters and parallel requests', async () => {
  const bridge = vi.fn(async (_server: string, _tool: string, args: unknown) => ({
    structuredContent: { value: (args as { a: number }).a * 2 },
    isError: false,
    content: [],
  }));
  const answer = await runEngine(
    `interface Input { a: number }; const x: Input = {a:2}; const vals = await Promise.all([codemode.one.multiply(x),codemode.two.multiply({a:5})]); const n=await codemode.one.multiply({a:vals[0].structuredContent.value}); console.log('done'); return [n.structuredContent.value, vals[1].structuredContent.value];`,
    limits,
    bridge,
  );
  expect(answer).toEqual({ result: [8, 10], logs: [['done']] });
  expect(bridge.mock.calls).toEqual([
    ['one', 'multiply', { a: 2 }],
    ['two', 'multiply', { a: 5 }],
    ['one', 'multiply', { a: 4 }],
  ]);
});
it('limits host calls and handles rejected calls', async () => {
  const bridge = vi.fn(async () => {
    throw new Error('test failure');
  });
  const answer = await runEngine(
    `const a=await codemode.s.t({}); const b=await codemode.s.t({}); return [a.content[0].text,b.content[0].text]`,
    { ...limits, maxCalls: 1 },
    bridge,
  );
  expect(answer.result).toEqual(['test failure', 'Maximum upstream calls exceeded']);
  expect(bridge).toHaveBeenCalledTimes(1);
});
it('isolates host and rejects syntax and runaway scripts', async () => {
  const bridge = vi.fn();
  expect(
    (
      await runEngine(
        `return [typeof process,typeof require,typeof fetch,typeof Deno];`,
        limits,
        bridge,
      )
    ).result,
  ).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);
  await expect(runEngine(`await import('node:fs');`, limits, bridge)).rejects.toThrow();
  expect(() => transpile('const x: =')).toThrow('TypeScript compilation failed');
  await expect(runEngine('while(true){}', { ...limits, cpuMs: 20 }, bridge)).rejects.toThrow();
  await expect(
    runEngine('return "x".repeat(2000);', { ...limits, maxOutputBytes: 100 }, bridge),
  ).rejects.toThrow('Final result exceeds output limit');
  await expect(runEngine('return 123;', { ...limits, maxCodeBytes: 1 }, bridge)).rejects.toThrow(
    'Code exceeds configured size limit',
  );
  await expect(runEngine('await new Promise(()=>{});', limits, bridge)).rejects.toThrow(
    'unresolved promise',
  );
  expect(await runEngine('console.log(1)', limits, bridge)).toEqual({ result: null, logs: [[1]] });
});
it('executes in a disposable worker', async () => {
  const call = vi.fn(async () => ({ content: [], structuredContent: { a: 42 }, isError: false }));
  expect(
    await runSandbox(
      'const answer:number=(await codemode.x.y({})).structuredContent.a; return answer;',
      limits,
      call,
    ),
  ).toEqual({ result: 42, logs: [] });
  await expect(runSandbox('while(true){}', { ...limits, cpuMs: 20 }, call)).rejects.toThrow();
  const controller = new AbortController();
  controller.abort();
  await expect(runSandbox('return 1', limits, call, controller.signal)).rejects.toThrow(
    'cancelled',
  );
});

it('serves worker RPC messages and errors', async () => {
  const { MessageChannel } = await import('node:worker_threads');
  const { serveWorker } = await import('../src/sandbox-worker.ts');
  for (const [code, expected] of [
    ['return (await codemode.server.tool({x:1})).result;', 'result'],
    ['throw new Error("bad");', 'error'],
  ]) {
    const { port1, port2 } = new MessageChannel();
    const messages: unknown[] = [];
    const finished = new Promise<void>((resolve) => {
      port1.on('message', (message) => {
        messages.push(message);
        if (message.type === 'call') {
          port1.postMessage({ id: message.id, result: { result: 42 } });
        } else resolve();
      });
    });
    await serveWorker(port2, code, limits);
    await finished;
    port1.close();
    expect(messages.at(-1)).toMatchObject({ type: expected });
    if (expected === 'result') {
      expect(messages[0]).toEqual({
        type: 'call',
        id: 1,
        server: 'server',
        tool: 'tool',
        args: { x: 1 },
      });
      expect(messages[1]).toEqual({ type: 'result', value: { result: 42, logs: [] } });
    }
  }
});
it('honors exact size boundaries and ignores late host results after returning', async () => {
  const code = 'return 1';
  expect(
    await runEngine(
      code,
      {
        ...limits,
        maxCodeBytes: Buffer.byteLength(code),
        maxOutputBytes: Buffer.byteLength(JSON.stringify({ result: 1, logs: [] })),
      },
      vi.fn(),
    ),
  ).toEqual({ result: 1, logs: [] });
  const large = await runEngine(
    'return await codemode.s.t({v:"too long"})',
    { ...limits, maxResultBytes: 2 },
    vi.fn(),
  );
  expect(large.result).toMatchObject({
    isError: true,
    content: [{ type: 'text', text: 'Arguments exceed configured size limit' }],
  });
  let resolve!: (value: unknown) => void;
  const bridge = vi.fn(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  const returned = await runEngine('codemode.s.t({}); return 99', limits, bridge);
  expect(returned.result).toBe(99);
  resolve({ result: 'late' });
  await new Promise((r) => setTimeout(r, 5));
  let reject!: (error: unknown) => void;
  const failing = vi.fn(
    () =>
      new Promise((_r, j) => {
        reject = j;
      }),
  );
  expect((await runEngine('codemode.s.t({}); return 8', limits, failing)).result).toBe(8);
  reject('late');
  await new Promise((r) => setTimeout(r, 5));
});
