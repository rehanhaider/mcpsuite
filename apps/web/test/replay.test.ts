import { afterEach, describe, expect, it, vi } from "vitest";
import { opQuery, saveOp } from "../src/lib/api.ts";
import { answerOnce } from "../src/server/replay.ts";

const requests = vi.hoisted((): Array<{ requestId?: string }> => []);
vi.mock("../src/server/fns.ts", () => ({
  op: async ({ data }: { data: { requestId?: string } }) => {
    requests.push(data);
    return JSON.stringify({ status: "ok", data: null });
  },
}));

afterEach(() => void vi.useRealTimers());

describe("a request the browser sends again", () => {
  it("shares the reply of the first one, while it runs and after", async () => {
    let finish!: (reply: string) => void;
    const run = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)));
    const first = answerOnce("ws:user:shared", run);
    const during = answerOnce("ws:user:shared", run);
    finish("saved");
    expect(await Promise.all([first, during, answerOnce("ws:user:shared", run)])).toEqual(["saved", "saved", "saved"]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("never shares a reply between keys", async () => {
    expect(await answerOnce("ws:user-1:same-id", async () => "one")).toBe("one");
    expect(await answerOnce("ws:user-2:same-id", async () => "two")).toBe("two");
  });

  it("forgets a reply a minute after it was given, not after it was asked for", async () => {
    vi.useFakeTimers();
    const run = vi.fn(() => new Promise<string>((resolve) => setTimeout(() => resolve("saved"), 90_000)));
    const slow = answerOnce("ws:user:slow", run);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await slow).toBe("saved");
    await vi.advanceTimersByTimeAsync(59_000);
    void answerOnce("ws:user:slow", run);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    void answerOnce("ws:user:slow", run);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("is told apart from a second click, which gets its own id", async () => {
    await saveOp("task.create", { title: "Call Ada" });
    await saveOp("task.create", { title: "Call Ada" });
    const [first, second] = requests.map((r) => r.requestId);
    expect(first).toMatch(/^[0-9a-z-]{8,64}$/);
    expect(second).toMatch(/^[0-9a-z-]{8,64}$/);
    expect(second).not.toBe(first);
  });

  it("has no id when it only loads a list, so its reply is not kept", async () => {
    requests.length = 0;
    await (opQuery("pendingAction.list").queryFn as () => Promise<unknown>)();
    expect(requests).toEqual([{ name: "pendingAction.list", input: {}, requestId: undefined }]);
  });
});
