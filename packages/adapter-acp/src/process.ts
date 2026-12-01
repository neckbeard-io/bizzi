// Spawns an ACP agent (`agy acp`, …) and connects the official ACP client to its stdio.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk/unstable';
import type { Logger } from '@bizzi/protocol';

const STDERR_KEEP = 16 * 1024;

export interface SpawnSpec {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the process could not be spawned at all. */
  error?: Error;
}

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI, '');
}

/** One agent process with an ACP client connection over its stdin/stdout. */
export class AcpProcess {
  readonly connection: acp.ClientConnection;
  readonly exited: Promise<ExitInfo>;
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #logger: Logger;
  readonly #label: string;
  #stderr = '';
  #stderrLine = '';
  #exit: ExitInfo | undefined;

  /** `app` carries the client-side handlers (permission requests, session updates, forms). */
  constructor(spec: SpawnSpec, app: acp.ClientApp, logger: Logger, label: string) {
    this.#logger = logger;
    this.#label = label;
    this.#child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // A write after the agent exits must not crash the node.
    this.#child.stdin.on('error', (err) => this.#logger.log('debug', `${label} stdin error`, { err: err.message }));
    const stream = acp.ndJsonStream(
      Writable.toWeb(this.#child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(this.#child.stdout) as ReadableStream<Uint8Array>,
    );
    this.connection = app.connect(stream);
    this.#child.stderr.setEncoding('utf8');
    this.#child.stderr.on('data', (d: string) => this.#onStderr(d));
    this.exited = new Promise<ExitInfo>((resolve) => {
      let settled = false;
      const done = (info: ExitInfo): void => {
        if (settled) return;
        settled = true;
        this.#exit = info;
        this.connection.close(new Error(describeExit(info, this.stderrTail(), label)));
        resolve(info);
      };
      this.#child.on('error', (error) => done({ code: null, signal: null, error }));
      // 'close' fires after stdio is drained, so every stdout line has been read.
      this.#child.on('close', (code, signal) => done({ code, signal }));
    });
  }

  get pid(): number | undefined {
    return this.#child.pid;
  }

  get exitInfo(): ExitInfo | undefined {
    return this.#exit;
  }

  describeExit(): string {
    return this.#exit ? describeExit(this.#exit, this.stderrTail(), this.#label) : `${this.#label} exited`;
  }

  /** Last ~16 KiB of stderr, ANSI codes stripped. */
  stderrTail(maxChars = 2000): string {
    const s = stripAnsi(this.#stderr).trim();
    return s.length > maxChars ? s.slice(s.length - maxChars) : s;
  }

  /** Close stdin (agy saves and exits on EOF), SIGTERM, then SIGKILL after graceMs. */
  async kill(graceMs = 3000): Promise<ExitInfo> {
    if (this.#exit) return this.#exit;
    try {
      this.#child.stdin.end();
    } catch {
      // ignore
    }
    const term = setTimeout(() => {
      if (!this.#exit) this.#child.kill('SIGTERM');
    }, Math.min(500, graceMs));
    const kill = setTimeout(() => {
      if (!this.#exit) this.#child.kill('SIGKILL');
    }, graceMs);
    try {
      return await this.exited;
    } finally {
      clearTimeout(term);
      clearTimeout(kill);
    }
  }

  #onStderr(d: string): void {
    this.#stderr += d;
    if (this.#stderr.length > STDERR_KEEP) this.#stderr = this.#stderr.slice(this.#stderr.length - STDERR_KEEP);
    this.#stderrLine += d;
    let nl: number;
    while ((nl = this.#stderrLine.indexOf('\n')) >= 0) {
      const line = stripAnsi(this.#stderrLine.slice(0, nl)).trimEnd();
      this.#stderrLine = this.#stderrLine.slice(nl + 1);
      if (line) this.#logger.log('debug', `${this.#label} stderr`, { line });
    }
  }
}

export function describeExit(info: ExitInfo, stderrTail: string, label: string): string {
  let msg: string;
  if (info.error) msg = `failed to start ${label}: ${info.error.message}`;
  else if (info.signal) msg = `${label} was killed by ${info.signal}`;
  else msg = `${label} exited with code ${info.code}`;
  if (stderrTail) msg += `: ${stderrTail.split('\n').slice(-5).join('\n')}`;
  return msg;
}
