// The desktop app's own core, reached directly even while the window shows a hub: to see whether this
// computer is on that hub (`hub.status`) and to add it (`hub.join`). Those methods only work locally.
import { BizziClient } from '@bizzi/client';
import type { MachineInfo, MethodName, MethodParams, MethodResult } from '@bizzi/protocol';

export interface LocalNode {
  machine: MachineInfo;
  request<M extends MethodName>(method: M, params: MethodParams<M>): Promise<MethodResult<M>>;
}

/** Whether this window belongs to a desktop app with a core of its own. */
export function hasLocalNode(): boolean {
  return typeof window !== 'undefined' && !!window.bizzi?.connection?.url;
}

/** Connect to this app's core, run `fn`, close. Rejects when there is none or it doesn't answer in time. */
export async function withLocalNode<T>(fn: (node: LocalNode) => Promise<T>, timeoutMs = 8000): Promise<T> {
  const conn = typeof window === 'undefined' ? undefined : window.bizzi?.connection;
  if (!conn?.url) throw new Error('This window has no local bizzi core.');
  const client = new BizziClient();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const hello = await Promise.race([
      client.connect(conn.url, conn.token),
      new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("This computer's bizzi core didn't answer.")), timeoutMs))),
    ]);
    return await fn({ machine: hello.machine, request: (method, params) => client.request(method, params) });
  } finally {
    clearTimeout(timer);
    client.close();
  }
}
