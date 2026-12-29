import { useLayoutEffect, useState } from "react";

/** Browsers fire a longer `setTimeout` at once, so wait in steps of at most this. */
export const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Calls `onExpired` once when `expiresAt` passes, at once if it already has.
 * Browsers pause timers in suspended tabs, so the deadline is checked again
 * when the page comes back. Returns the cleanup. Without a valid deadline it
 * starts nothing.
 */
export function watchAccessExpiry(expiresAt: string | null, onExpired: () => void): () => void {
  const deadline = Date.parse(expiresAt ?? "");
  if (!Number.isFinite(deadline)) return () => {};

  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", check);
    window.removeEventListener("pageshow", check);
  };
  function check() {
    clearTimeout(timer);
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      timer = setTimeout(check, Math.min(remaining, MAX_TIMEOUT_MS));
      return;
    }
    stop();
    onExpired();
  }

  document.addEventListener("visibilitychange", check);
  window.addEventListener("pageshow", check);
  check();
  return stop;
}

/**
 * True once this workspace's active access has passed its deadline. The answer
 * belongs to one workspace and deadline, so new access opens the app again,
 * while a refetch that returns the same deadline (the server clock is behind)
 * neither opens it nor refetches again.
 */
export function useAccessExpired(
  workspaceId: string | undefined,
  access: { mode: "active" | "locked"; expiresAt: string | null } | undefined,
  refetch: () => unknown,
): boolean {
  const expiresAt = access?.mode === "active" ? access.expiresAt : null;
  const key = expiresAt === null ? null : `${workspaceId} ${expiresAt}`;
  const [expiredKey, setExpiredKey] = useState<string | null>(null);

  // Layout effect: access that has already expired is hidden before it is painted.
  useLayoutEffect(
    () =>
      watchAccessExpiry(expiresAt, () => {
        setExpiredKey(key);
        void refetch();
      }),
    [expiresAt, key, refetch],
  );

  return key !== null && key === expiredKey;
}
