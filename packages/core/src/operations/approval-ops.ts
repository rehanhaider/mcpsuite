/** Pending action review — the human (or explicitly authorized agent) side of the approval gate. */
import { z } from "zod";
import { OpError } from "../errors.ts";
import { zId, PENDING_STATUSES, type PendingAction } from "../domain.ts";
import { nowIso } from "../ids.ts";
import { canCancelPendingAction } from "../policy.ts";
import { defineOperation, type OpCtx } from "./define.ts";
import { audit, found } from "./helpers.ts";

async function ownPendingAction(op: OpCtx, id: string): Promise<PendingAction> {
  const pa = await op.ports.pendingActions.get(id);
  const isRequester = op.ctx.actorType === "agent"
    ? pa?.requestedByClientId === op.ctx.clientId && !!op.ctx.clientId
    : op.ctx.actorType === "human" && pa?.requestedByUserId === op.ctx.userId && !!op.ctx.userId;
  if (!pa || !isRequester) throw OpError.notFound("pending action", id);
  return pa;
}

export const approvalOps = [
  defineOperation({
    name: "pendingAction.list",
    title: "List pending actions",
    description:
      "List approval requests (default: status=pending). A large stored input, preview or result is left out: the field is null and inputOmittedBytes/previewOmittedBytes/resultOmittedBytes gives its size. Fetch it with pendingAction.get.",
    input: z.object({ status: z.enum(PENDING_STATUSES).optional().default("pending") }),
    minRole: "member",
    scope: "approvals",
    handler: ({ ports }, { status }) => ports.pendingActions.list(status),
  }),

  defineOperation({
    name: "pendingAction.get",
    title: "Get pending action",
    description: "Fetch one approval request with its full stored input, preview and result.",
    input: z.object({ id: zId }),
    minRole: "member",
    scope: "approvals",
    handler: async ({ ports }, { id }) => found(await ports.pendingActions.get(id), "pending action", id),
  }),

  defineOperation({
    name: "pendingAction.getOwnTask",
    title: "Get own approval task",
    description: "Fetch one approval request owned by the requester and expire it when due.",
    input: z.object({ id: zId }),
    minRole: "member",
    scope: "approvals",
    requesterOnly: true,
    mcpExpose: false,
    handler: async (op, { id }) => {
      const pa = await ownPendingAction(op, id);
      if (pa.status !== "pending" || pa.expiresAt >= nowIso()) return pa;
      const cancelled = await op.ports.pendingActions.transitionIfPending(id, { status: "cancelled", reviewNote: "expired" });
      if (!cancelled) return found(await op.ports.pendingActions.get(id), "pending action", id);
      await audit(op, {
        operation: "pendingAction.expire",
        entityType: "pending_action",
        entityId: id,
        summary: `Expired pending ${pa.operation}`,
      });
      return found(await op.ports.pendingActions.get(id), "pending action", id);
    },
  }),

  defineOperation({
    name: "pendingAction.reject",
    title: "Reject pending action",
    description: "Reject an approval request with an optional note.",
    input: z.object({ id: zId, note: z.string().max(2000).nullish() }),
    minRole: "admin",
    scope: "approvals",
    handler: async (op, { id, note }) => {
      const pa = found(await op.ports.pendingActions.get(id), "pending action", id);
      if (pa.status !== "pending") throw OpError.validation(`Action is already ${pa.status}`);
      const rejected = await op.ports.pendingActions.transitionIfPending(id, {
        status: "rejected",
        reviewedByUserId: op.ctx.userId,
        reviewNote: note ?? null,
      });
      if (!rejected) return found(await op.ports.pendingActions.get(id), "pending action", id);
      await audit(op, {
        operation: "pendingAction.reject",
        entityType: "pending_action",
        entityId: id,
        summary: `Rejected pending ${pa.operation}`,
        meta: { note },
      });
      return found(await op.ports.pendingActions.get(id), "pending action", id);
    },
  }),

  defineOperation({
    name: "pendingAction.cancel",
    title: "Cancel pending action",
    description: "Cancel your own pending approval request.",
    input: z.object({ id: zId }),
    minRole: "member",
    scope: "write",
    handler: async (op, { id }) => {
      const pa = found(await op.ports.pendingActions.get(id), "pending action", id);
      if (pa.status !== "pending") throw OpError.validation(`Action is already ${pa.status}`);
      if (!canCancelPendingAction(op.ctx, pa)) {
        throw OpError.forbidden("Only the requester or an admin can cancel");
      }
      const agentSelfCancel = op.ctx.actorType === "agent" && !!op.ctx.clientId && pa.requestedByClientId === op.ctx.clientId;
      const cancelled = await op.ports.pendingActions.transitionIfPending(id, {
        status: "cancelled",
        reviewedByUserId: agentSelfCancel ? null : op.ctx.userId,
      });
      if (!cancelled) return found(await op.ports.pendingActions.get(id), "pending action", id);
      await audit(op, {
        operation: "pendingAction.cancel",
        entityType: "pending_action",
        entityId: id,
        summary: `Cancelled pending ${pa.operation}`,
      });
      return found(await op.ports.pendingActions.get(id), "pending action", id);
    },
  }),

  defineOperation({
    name: "pendingAction.cancelOwnTask",
    title: "Cancel own approval task",
    description: "Cancel one approval request owned by the requester.",
    input: z.object({ id: zId }),
    minRole: "member",
    scope: "approvals",
    requesterOnly: true,
    mcpExpose: false,
    handler: async (op, { id }) => {
      const pa = await ownPendingAction(op, id);
      if (pa.status !== "pending") return pa;
      const cancelled = await op.ports.pendingActions.transitionIfPending(id, { status: "cancelled", reviewedByUserId: op.ctx.actorType === "agent" ? null : op.ctx.userId });
      if (!cancelled) return found(await op.ports.pendingActions.get(id), "pending action", id);
      await audit(op, {
        operation: "pendingAction.cancel",
        entityType: "pending_action",
        entityId: id,
        summary: `Cancelled pending ${pa.operation}`,
      });
      return found(await op.ports.pendingActions.get(id), "pending action", id);
    },
  }),

  // NOTE: pendingAction.approve is defined in the executor module because it
  // needs to re-dispatch the stored operation through the catalog.
];

export const zApproveInput = z.object({ id: zId, note: z.string().max(2000).nullish() });
