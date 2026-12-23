// Runs the recognizer process: started for the first recording, stopped once it has been idle for a while.

import { fork, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { delimiter, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WorkerReply } from './worker.ts';

export interface Transcriber {
  transcribe(pcm: Uint8Array, hotwords: string[]): Promise<string>;
  stop(): void;
}

/** The engine's native package for this machine, or undefined where there is none. */
export function engineDir(platform = process.platform, arch = process.arch): string | undefined {
  try {
    const require = createRequire(import.meta.url);
    const from = createRequire(require.resolve('sherpa-onnx-node'));
    return dirname(from.resolve(`sherpa-onnx-${platform === 'win32' ? 'win' : platform}-${arch}/package.json`));
  } catch {
    return undefined;
  }
}

/** Long enough to keep a conversation quick; the model is back in a couple of seconds after that. */
const IDLE_MS = 5 * 60_000;

export function createTranscriber(modelDir: string, o: { idleMs?: number; worker?: string; timeoutMs?: number } = {}): Transcriber {
  let child: ChildProcess | undefined;
  let idle: NodeJS.Timeout | undefined;
  let next = 0;
  const waiting = new Map<number, { resolve(text: string): void; reject(err: Error): void }>();

  const fail = (c: ChildProcess, err: Error): void => {
    if (child !== c) return;
    child = undefined;
    for (const w of waiting.values()) w.reject(err);
    waiting.clear();
  };

  function start(): ChildProcess {
    if (child) return child;
    const libs = engineDir();
    // Linux finds the engine's shared libraries through this; elsewhere they are found next to the addon.
    const env = libs && process.platform === 'linux' ? { ...process.env, LD_LIBRARY_PATH: [libs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(delimiter) } : process.env;
    const threads = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));
    const c = fork(o.worker ?? fileURLToPath(new URL('./worker.ts', import.meta.url)), [modelDir, String(threads)], { env, execArgv: [], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    c.on('message', (m: WorkerReply) => {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (waiting.size === 0) rest();
      if ('error' in m) w?.reject(new Error(m.error));
      else w?.resolve(m.text);
    });
    c.on('error', (err) => fail(c, err));
    c.on('exit', (code, signal) => fail(c, new Error(`the speech engine stopped (${signal ?? `exit code ${code}`})`)));
    child = c;
    return c;
  }

  function rest(): void {
    clearTimeout(idle);
    idle = setTimeout(stop, o.idleMs ?? IDLE_MS);
    idle.unref();
  }

  function stop(): void {
    clearTimeout(idle);
    const c = child;
    if (!c) return;
    fail(c, new Error('the speech engine was stopped'));
    c.kill();
  }

  return {
    transcribe(pcm, hotwords) {
      clearTimeout(idle);
      const c = start();
      const id = ++next;
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          // Stuck: start over with the next recording.
          fail(c, new Error('the speech engine took too long'));
          c.kill('SIGKILL');
        }, o.timeoutMs ?? 110_000);
        timer.unref();
        const settle = <T>(fn: (v: T) => void) => (v: T) => {
          clearTimeout(timer);
          fn(v);
        };
        waiting.set(id, { resolve: settle(resolve), reject: settle(reject) });
        c.send({ id, pcm, hotwords }, (err) => {
          if (err) fail(c, err);
        });
      });
    },
    stop,
  };
}
