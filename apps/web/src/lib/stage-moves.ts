/**
 * Stage moves on the leads and deals boards. A dropped card shows in its new
 * column at once. Until the server answers, the move is laid over the cached
 * list instead of written into it: a list response that is older than the move
 * cannot undo it, and a failed move takes back only itself.
 */
import { useMutationState, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import type { Page } from "@mcpsuite/core/domain";
import { invalidateAfter, saveOp, toastFailure } from "~/lib/api.ts";

type StageEntity = "engagement" | "deal";
/** The order a list was requested in; part of the operation's input. */
interface ListOrder {
  sort?: string;
  dir?: string;
}
export interface StageMove {
  id: string;
  /** Fields to show while the move is being saved. */
  change: { stageId: string };
}

const movesKey = (entity: StageEntity) => ["stageMove", entity];

/** `items` with `change` applied to one record, which sits where the list's order puts a record changed just now. */
export function withChange<T extends { id: string }>(items: T[], id: string, change: object, order: ListOrder): T[] {
  const item = items.find((x) => x.id === id);
  if (!item) return items;
  const changed = { ...item, ...change };
  if (order.sort !== "updatedAt" && order.sort !== "lastActivityAt") return items.map((x) => (x === item ? changed : x));
  const rest = items.filter((x) => x !== item);
  return order.dir === "asc" ? [...rest, changed] : [changed, ...rest];
}

export function withMoves<T extends { id: string }>(items: T[], moves: StageMove[], order: ListOrder): T[] {
  return moves.reduce((acc, move) => withChange(acc, move.id, move.change, order), items);
}

/** Moves of one entity that the server has not answered yet, oldest first. */
export const pendingMoves = (entity: StageEntity) => ({
  filters: { mutationKey: movesKey(entity), status: "pending" as const },
  select: (mutation: { state: { variables: unknown } }) => mutation.state.variables as StageMove,
});

/** The newest save of each record that is still running or waiting for an older one. */
const lastSave = new Map<string, Promise<unknown>>();

export function saveMove(queryClient: QueryClient, entity: StageEntity, move: StageMove): void {
  const name = `${entity}.updateStage`;
  const previous = lastSave.get(move.id);
  const save = queryClient
    .getMutationCache()
    .build<object, Error, StageMove, unknown>(queryClient, {
      mutationKey: movesKey(entity),
      // Offline, fail at once and put the card back rather than wait unsaved.
      networkMode: "always",
      mutationFn: async ({ id, change }) => {
        // Moves of one record are sent one after another, so the last drop wins. A React Query
        // `scope` would do the same, but holds the next move back while the tab is hidden.
        await previous;
        return saveOp(name, { id, stageId: change.stageId });
      },
      onSuccess: async (record) => {
        // Responses already on their way may be older than the move.
        await queryClient.cancelQueries({
          predicate: ({ queryKey: [kind, op] }) => kind === "op" && typeof op === "string" && op.startsWith(`${entity}.`),
        });
        // The pending move is dropped after this, so the lists must have it even if the refetch fails.
        for (const { queryKey } of queryClient.getQueryCache().findAll({ queryKey: ["op", `${entity}.list`] })) {
          queryClient.setQueryData<Page<{ id: string }>>(
            queryKey,
            (page) => page && { ...page, items: withChange(page.items, move.id, record, queryKey[2] as ListOrder) },
          );
        }
        invalidateAfter(queryClient, name);
      },
      onError: (error) => {
        toastFailure(error);
        // A lost reply may still have been saved: show what the server has.
        invalidateAfter(queryClient, name);
      },
    })
    .execute(move)
    .catch(() => {}) // Reported by onError.
    .finally(() => {
      if (lastSave.get(move.id) === save) lastSave.delete(move.id);
    });
  lastSave.set(move.id, save);
}

/** The list as it looks with the moves still being saved, and the function that moves a record. */
export function useStageMoves<T extends { id: string }>(
  entity: StageEntity,
  items: T[] | undefined,
  order: ListOrder,
): [T[], (id: string, change: Partial<T> & { stageId: string }) => void] {
  const queryClient = useQueryClient();
  const moves = useMutationState(pendingMoves(entity));
  const { sort, dir } = order;
  const shown = useMemo(() => withMoves(items ?? [], moves, { sort, dir }), [items, moves, sort, dir]);
  return [
    shown,
    (id, change) => {
      const at = new Date().toISOString();
      saveMove(queryClient, entity, { id, change: { updatedAt: at, lastActivityAt: at, ...change } });
    },
  ];
}
