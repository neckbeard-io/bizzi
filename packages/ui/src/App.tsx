import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { BizziProvider } from './app/context.tsx';
import { desktopConnection, forgetTarget, loadStartupEnv, resolveInitialTarget } from './lib/connection.ts';
import type { ConnectionTarget } from './lib/connection.ts';
import { pairCodeFromLocation } from './lib/router.ts';
import { ConnectScreen } from './views/ConnectScreen.tsx';
import { StartingScreen } from './views/StartingScreen.tsx';
import { Shell } from './views/Shell.tsx';

export function App(): ReactNode {
  // Opened from a hub's pairing link: show the pairing form first.
  const [pairCode] = useState(() => pairCodeFromLocation(window.location));
  const [target, setTarget] = useState<ConnectionTarget | null>(() => (pairCode ? null : resolveInitialTarget(loadStartupEnv())));
  const [lastError, setLastError] = useState<string | null>(null);
  // Desktop app whose core is still coming up (or being replaced after an update): wait for it, then
  // go straight on to it (the desktop tells the page; it doesn't reload it).
  const [waitForCore, setWaitForCore] = useState(() => !pairCode && window.bizzi?.coreStarting === true);
  const waiting = !target && waitForCore;
  useEffect(() => {
    if (!waiting) return;
    const go = (): void => {
      const c = desktopConnection();
      if (!c) return;
      const t = resolveInitialTarget({ ...loadStartupEnv(), bridge: { ...window.bizzi, connection: c } });
      // Only the first start waits: a later Disconnect must land on the connect screen, not bounce
      // straight back onto this computer's core.
      setWaitForCore(false);
      if (t) setTarget(t);
    };
    go(); // it may have come up between the first render and this effect
    return window.bizzi?.onConnection?.(go);
  }, [waiting]);

  const disconnect = useCallback(() => {
    forgetTarget();
    const url = new URL(window.location.href);
    if (url.searchParams.has('mock') || url.searchParams.has('pair')) {
      url.searchParams.delete('mock');
      url.searchParams.delete('demo');
      url.searchParams.delete('pair');
      window.history.replaceState(null, '', url);
    }
    setTarget(null);
  }, []);

  const fail = useCallback(
    (message: string) => {
      setLastError(message);
      disconnect();
    },
    [disconnect],
  );

  if (!target && waitForCore) return <StartingScreen onConfigure={() => setWaitForCore(false)} />;
  if (!target) {
    return (
      <ConnectScreen
        error={lastError}
        pairCode={pairCode}
        onConnect={(t) => {
          setLastError(null);
          if (window.location.hash.startsWith('#/pair')) {
            const url = new URL(window.location.href);
            url.hash = '';
            window.history.replaceState(null, '', url);
          }
          setTarget(t);
        }}
      />
    );
  }
  return (
    <BizziProvider target={target} onDisconnect={disconnect} onError={fail}>
      <Shell onFatal={fail} />
    </BizziProvider>
  );
}
