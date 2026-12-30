// Requests to show one item of a session's conversation, from outside its timeline (the Links tab). One made
// while the chat isn't mounted (a side tab on a narrow window) waits until it is, like find.ts.
import { useEffect } from 'react';

type JumpListener = (itemId: string, selector: string) => void;
interface JumpRequest {
  sessionId: string;
  itemId: string;
  /** What to bring to the middle and flash inside the item. */
  selector: string;
}
const listeners = new Map<JumpListener, string>();
let pending: JumpRequest | null = null;

/** False: that session's timeline isn't mounted; it jumps when it mounts. */
export function requestJump(req: JumpRequest): boolean {
  let delivered = false;
  for (const [l, sessionId] of listeners) {
    if (sessionId !== req.sessionId) continue;
    l(req.itemId, req.selector);
    delivered = true;
  }
  pending = delivered ? null : req;
  return delivered;
}

/** `onJump` must keep its identity between renders. */
export function useJumpRequests(sessionId: string, onJump: JumpListener): void {
  useEffect(() => {
    listeners.set(onJump, sessionId);
    if (pending?.sessionId === sessionId) {
      const { itemId, selector } = pending;
      pending = null;
      onJump(itemId, selector);
    }
    return () => {
      listeners.delete(onJump);
    };
  }, [sessionId, onJump]);
}
