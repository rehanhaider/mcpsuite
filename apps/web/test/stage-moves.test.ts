import { QueryClient, QueryObserver, focusManager, onlineManager } from "@tanstack/react-query";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dealStageChange } from "@mcpsuite/core/domain";
import { opQuery } from "../src/lib/api.ts";
import { pendingMoves, saveMove, withChange, withMoves } from "../src/lib/stage-moves.ts";

interface Call {
  name: string;
  input: { id: string; stageId: string };
  ok(data: unknown): Promise<void>;
  fail(code: string): Promise<void>;
  drop(): Promise<void>;
}
/** Requests in the order they were sent. Each test answers them in the order it needs. */
const calls = vi.hoisted((): Call[] => []);
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("../src/server/fns.ts", () => ({
  op: ({ data }: { data: { name: string; input: Call["input"] } }) =>
    new Promise<string>((resolve, reject) => {
      calls.push({
        ...data,
        ok: (result) => (resolve(JSON.stringify({ status: "ok", data: result })), settle()),
        fail: (code) => (resolve(JSON.stringify({ status: "error", error: { code, message: code } })), settle()),
        drop: () => (reject(new TypeError("Failed to fetch")), settle()),
      });
    }),
}));
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

interface Card {
  id: string;
  stageId: string;
  probability?: number;
}
const board = { sort: "title", dir: "asc", limit: 500 };
const start: Card[] = [
  { id: "a", stageId: "new" },
  { id: "b", stageId: "new" },
];
const page = (items: Card[]) => ({ items, total: items.length });
const sent = (name: string) => calls.filter((c) => c.name === name);
const saves = () => sent("engagement.updateStage");
const lists = () => sent("engagement.list");

let client: QueryClient;
let stop: () => void;

/** The stages a board shows: the cached list with the pending moves on top. */
function shown(input: object = board): Record<string, string> {
  const items = client.getQueryData<{ items: Card[] }>(["op", "engagement.list", input])!.items;
  const { filters, select } = pendingMoves("engagement");
  const moves = client.getMutationCache().findAll(filters).map(select);
  return Object.fromEntries(withMoves(items, moves, board).map((c) => [c.id, c.stageId]));
}
/** Drops a card; await it before looking at the request. */
const move = (id: string, stageId: string) => (saveMove(client, "engagement", { id, change: { stageId } }), settle());

beforeEach(async () => {
  calls.length = 0;
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.mount();
  stop = new QueryObserver(client, opQuery("engagement.list", board)).subscribe(() => {});
  await lists()[0]!.ok(page(start));
});
afterEach(() => {
  stop();
  client.unmount();
  client.clear();
  onlineManager.setOnline(true);
  focusManager.setFocused(undefined);
  vi.mocked(toast.error).mockClear();
});

describe("a move on the board", () => {
  it("shows at once, before any reply, and stays after the save and the refetch", async () => {
    const sending = move("a", "won");
    expect(shown()).toEqual({ a: "won", b: "new" });
    await sending;
    expect(saves().map((c) => c.input)).toEqual([{ id: "a", stageId: "won" }]);

    await saves()[0]!.ok({ id: "a", stageId: "won" });
    expect(shown()).toEqual({ a: "won", b: "new" });
    expect(lists()).toHaveLength(2);
    await lists()[1]!.ok(page([{ id: "a", stageId: "won" }, start[1]!]));
    expect(shown()).toEqual({ a: "won", b: "new" });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("is not undone by a list response that is older than the move", async () => {
    void client.refetchQueries({ queryKey: ["op", "engagement.list"] });
    await move("a", "won");
    await lists()[1]!.ok(page(start));
    expect(shown().a).toBe("won");

    void client.refetchQueries({ queryKey: ["op", "engagement.list"] });
    await saves()[0]!.ok({ id: "a", stageId: "won" });
    await lists()[2]!.ok(page(start));
    expect(shown().a).toBe("won");
  });

  it("restarts a first load that began before the save", async () => {
    const other = { ...board, stageId: "won" };
    const unsubscribe = new QueryObserver(client, opQuery("engagement.list", other)).subscribe(() => {});
    await move("a", "won");
    await saves()[0]!.ok({ id: "a", stageId: "won" });
    const [stale, fresh] = lists().filter((c) => "stageId" in c.input);
    await stale!.ok(page(start));
    await fresh!.ok(page([{ id: "a", stageId: "won" }]));
    expect(shown(other)).toEqual({ a: "won" });
    unsubscribe();
  });

  it("goes back with an error when the save fails, and loads what the server has", async () => {
    await move("a", "won");
    await saves()[0]!.fail("version_conflict");
    expect(shown()).toEqual({ a: "new", b: "new" });
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("version_conflict", { duration: 6000 });

    await lists()[1]!.ok(page([{ id: "a", stageId: "lost" }, start[1]!]));
    expect(shown().a).toBe("lost");
  });

  it("keeps a saved move when the refetch after it fails", async () => {
    await move("a", "won");
    await saves()[0]!.ok({ id: "a", stageId: "won" });
    await lists()[1]!.drop();
    expect(shown().a).toBe("won");
  });

  it("updates every cached copy of the list and marks the record page stale", async () => {
    const table = { ...board, limit: 50 };
    client.setQueryData(["op", "engagement.list", table], page(start));
    client.setQueryData(["op", "engagement.getContext", { id: "a" }], {});
    await move("a", "won");
    await saves()[0]!.ok({ id: "a", stageId: "won" });
    expect(shown(table).a).toBe("won");
    for (const key of [["op", "engagement.list", table], ["op", "engagement.getContext", { id: "a" }]])
      expect(client.getQueryState(key)!.isInvalidated).toBe(true);
  });
});

describe("several moves", () => {
  it("of different cards run together, and a failure takes back only its own card", async () => {
    await move("a", "won");
    await move("b", "lost");
    expect(saves()).toHaveLength(2);
    await saves()[1]!.ok({ id: "b", stageId: "lost" });
    // The refetch after b was read before a was saved.
    await lists()[1]!.ok(page([start[0]!, { id: "b", stageId: "lost" }]));
    expect(shown()).toEqual({ a: "won", b: "lost" });
    await saves()[0]!.fail("version_conflict");
    expect(shown()).toEqual({ a: "new", b: "lost" });
  });

  it("of one card are sent in order, and the last one wins", async () => {
    await move("a", "lost");
    await move("a", "won");
    expect(shown().a).toBe("won");
    expect(saves()).toHaveLength(1);
    await saves()[0]!.ok({ id: "a", stageId: "lost" });
    expect(shown().a).toBe("won");
    expect(saves().map((c) => c.input.stageId)).toEqual(["lost", "won"]);
    await saves()[1]!.ok({ id: "a", stageId: "won" });
    expect(shown().a).toBe("won");
  });

  it("of one card are all sent while the tab is hidden", async () => {
    await move("a", "lost");
    await move("a", "won");
    focusManager.setFocused(false);
    await saves()[0]!.ok({ id: "a", stageId: "lost" });
    expect(saves().map((c) => c.input.stageId)).toEqual(["lost", "won"]);
    await saves()[1]!.ok({ id: "a", stageId: "won" });
    expect(shown().a).toBe("won");
  });

  it("of one card survive the failure of an older move", async () => {
    await move("a", "lost");
    await move("a", "won");
    await saves()[0]!.fail("version_conflict");
    expect(shown().a).toBe("won");
    await saves()[1]!.ok({ id: "a", stageId: "won" });
    expect(shown().a).toBe("won");
  });

  it("of one card go back to the last saved stage when the newer one fails", async () => {
    await move("a", "lost");
    await move("a", "won");
    await saves()[0]!.ok({ id: "a", stageId: "lost" });
    await saves()[1]!.fail("version_conflict");
    expect(shown().a).toBe("lost");
  });

  it("of one card go back to the start when all fail", async () => {
    await move("a", "lost");
    await move("a", "won");
    await saves()[0]!.fail("version_conflict");
    await saves()[1]!.fail("version_conflict");
    expect(shown().a).toBe("new");
    expect(toast.error).toHaveBeenCalledTimes(2);
  });
});

describe("offline", () => {
  it("tries at once, puts the card back with an error, and refetches after reconnecting", async () => {
    onlineManager.setOnline(false);
    await move("a", "won");
    expect(saves()).toHaveLength(1);
    await saves()[0]!.drop();
    expect(shown().a).toBe("new");
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Failed to fetch", { duration: 6000 });
    expect(lists()).toHaveLength(1);

    onlineManager.setOnline(true);
    await settle();
    // The move had reached the server; only its reply was lost.
    await lists()[1]!.ok(page([{ id: "a", stageId: "won" }, start[1]!]));
    expect(shown().a).toBe("won");
    expect(saves()).toHaveLength(1);
  });
});

describe("withChange", () => {
  const ids = (sort: string, dir: string) => withChange(start, "b", { stageId: "won" }, { sort, dir }).map((c) => c.id);

  it("puts the record where the refetched list will have it", () => {
    expect(ids("updatedAt", "desc")).toEqual(["b", "a"]);
    expect(ids("lastActivityAt", "desc")).toEqual(["b", "a"]);
    expect(withChange(start, "a", {}, { sort: "updatedAt", dir: "asc" }).map((c) => c.id)).toEqual(["b", "a"]);
    expect(ids("title", "desc")).toEqual(["a", "b"]);
  });

  it("leaves a list without the record alone", () => {
    expect(withChange(start, "z", { stageId: "won" }, board)).toBe(start);
  });
});

describe("dealStageChange", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const stage = (outcome: "won" | "lost" | "done" | "dropped" | null, probability: number | null) => ({ id: "s", outcome, probability });

  it.each(["won", "lost"] as const)("closes a deal moved to a %s stage", (outcome) => {
    expect(dealStageChange({ status: "open", probability: 40 }, stage(outcome, 100), at)).toEqual({
      stageId: "s", probability: 100, status: outcome, closedAt: at,
    });
  });
  it("reopens a closed deal moved to an open stage", () => {
    expect(dealStageChange({ status: "lost", probability: 0 }, stage(null, 25), at)).toEqual({
      stageId: "s", probability: 25, status: "open", closedAt: null,
    });
  });
  it("keeps the deal's probability when the stage has none, and leaves an open deal's status out", () => {
    expect(dealStageChange({ status: "open", probability: 40 }, stage(null, null), at)).toEqual({ stageId: "s", probability: 40 });
  });
});
