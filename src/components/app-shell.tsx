"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import Shell from "./shell";

const subscribe = () => () => {};

// The app is all client state (localStorage, current date for due labels),
// so nothing renders on the server; the shell mounts once we're in the browser.
export function AppShell({ children }: { children: ReactNode }) {
  const inBrowser = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  return inBrowser ? <Shell>{children}</Shell> : null;
}
