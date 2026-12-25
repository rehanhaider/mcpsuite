/**
 * A browser that loses a reused connection before the reply arrives sends the
 * same POST again by itself, and the page never knows. The server may have
 * saved the first one already, so the copy must get that reply instead of
 * running again. Kept in memory: the browser resends at once, and the web app
 * runs as one process.
 */
const KEEP_MS = 60_000;
const replies = new Map<string, Promise<string>>();

/** Runs `run` once per key; a copy waits for, or gets, the first one's reply. */
export function answerOnce(key: string, run: () => Promise<string>): Promise<string> {
  const earlier = replies.get(key);
  if (earlier) return earlier;
  const reply = run();
  replies.set(key, reply);
  const forget = () => setTimeout(() => replies.delete(key), KEEP_MS).unref();
  reply.then(forget, forget);
  return reply;
}
