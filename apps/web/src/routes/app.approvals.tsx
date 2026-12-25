import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Bot, Check, ChevronDown, ShieldCheck, X } from "lucide-react";
import { useEffect, useState } from "react";
import { z } from "zod";
import { PENDING_STATUSES, type McpClient, type PendingAction, type PendingActionListItem, type User } from "@mcpsuite/core/domain";
import { canCancelPendingAction } from "@mcpsuite/core/policy";
import { invalidateAfter, opQuery, useOp } from "~/lib/api.ts";
import { chipClass, type Tone } from "~/lib/colors.ts";
import { formatBytes, formatDateTime, relativeTime } from "~/lib/format.ts";
import { ButtonSpinner, EmptyState, Modal, PageHeader, Spinner } from "~/components/ui.tsx";
import { Button } from "~/components/ui/button.tsx";
import { Textarea } from "~/components/ui/textarea.tsx";
import { whoamiQuery } from "~/routes/__root.tsx";

const searchSchema = z.object({
  status: z.enum(PENDING_STATUSES).catch("pending"),
  action: z.string().optional(),
});

export const Route = createFileRoute("/app/approvals")({
  validateSearch: searchSchema,
  component: ApprovalsPage,
});

const RISK_TONE: Record<string, Tone> = {
  destructive: "error",
  bulk: "warning",
  config: "info",
  data: "warning",
  admin: "error",
};

function ApprovalsPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const auth = useQuery(whoamiQuery).data;
  const isAdmin = auth?.role === "owner" || auth?.role === "admin";

  const actions = useQuery(opQuery<PendingActionListItem[]>("pendingAction.list", { status: search.status }));
  const linkedAction = useQuery({
    ...opQuery<PendingAction>("pendingAction.get", { id: search.action }),
    enabled: !!search.action,
  });
  const clients = useQuery({ ...opQuery<McpClient[]>("mcpClient.list"), enabled: isAdmin });
  const users = useQuery(opQuery<User[]>("user.list"));
  const visibleActions: PendingActionListItem[] = linkedAction.data
    ? [{ ...linkedAction.data, inputOmittedBytes: null, previewOmittedBytes: null, resultOmittedBytes: null }, ...(actions.data ?? []).filter((pa) => pa.id !== linkedAction.data.id)]
    : (actions.data ?? []);

  const requesterName = (pa: PendingActionListItem): string => {
    if (pa.requestedByClientId) return clients.data?.find((c) => c.id === pa.requestedByClientId)?.name ?? "MCP agent";
    if (pa.requestedByUserId) return users.data?.find((u) => u.id === pa.requestedByUserId)?.name ?? "user";
    return "system";
  };

  return (
    <div>
      <PageHeader
        title="Approvals"
        subtitle="Risky agent actions wait here for a human decision. Approve to execute with the stored input."
      />

      <div className="mb-4 flex flex-wrap gap-1">
        {PENDING_STATUSES.map((s) => (
          <Button
            key={s}
            variant={search.status === s ? "secondary" : "ghost"}
            size="xs"
            className="capitalize"
            onClick={() => navigate({ search: { status: s }, replace: true })}
          >
            {s}
          </Button>
        ))}
      </div>

      {actions.isLoading || linkedAction.isLoading ? (
        <Spinner />
      ) : visibleActions.length === 0 ? (
        <EmptyState
          icon={<ShieldCheck className="size-10 text-foreground/20" />}
          title={search.status === "pending" ? "Nothing waiting for review" : `No ${search.status} actions`}
          hint={
            search.status === "pending"
              ? "When an agent attempts a risky operation (bulk edits, deletes, config changes) it lands here."
              : undefined
          }
        />
      ) : (
        <div className="space-y-3">
          {visibleActions.map((pa) => (
            <PendingCard key={pa.id} action={pa} requester={requesterName(pa)} isAdmin={isAdmin} canCancel={!!auth && canCancelPendingAction({ role: auth.role, userId: auth.user.id, clientId: null }, pa)} reviewer={users.data ?? []} linked={search.action === pa.id} />
          ))}
        </div>
      )}
    </div>
  );
}

function PendingCard({
  action: pa,
  requester,
  isAdmin,
  canCancel,
  reviewer,
  linked,
}: {
  action: PendingActionListItem;
  requester: string;
  isAdmin: boolean;
  canCancel: boolean;
  reviewer: User[];
  linked: boolean;
}) {
  const [detailsOpen, setDetailsOpen] = useState(linked);
  const [rejectOpen, setRejectOpen] = useState(false);
  // The list leaves out large values; fetch them when someone opens the details.
  const full = useQuery({
    ...opQuery<PendingAction>("pendingAction.get", { id: pa.id }),
    enabled:
      detailsOpen &&
      (pa.inputOmittedBytes !== null || pa.previewOmittedBytes !== null || pa.resultOmittedBytes !== null),
    refetchOnWindowFocus: false, // can be many megabytes
    networkMode: "always", // fail when offline instead of waiting without a message
  });
  const queryClient = useQueryClient();
  const approve = useOp("pendingAction.approve", { successToast: "Approved & executed" });
  const cancel = useOp("pendingAction.cancel", { successToast: "Cancelled" });
  const isPending = pa.status === "pending";
  const reviewedBy = pa.reviewedByUserId ? reviewer.find((u) => u.id === pa.reviewedByUserId)?.name : null;

  useEffect(() => {
    if (!linked) return;
    setDetailsOpen(true);
    document.getElementById(pa.id)?.scrollIntoView({ block: "center" });
  }, [linked, pa.id]);

  return (
    <div id={pa.id} className={`rounded-xl border bg-card ${linked ? "border-primary" : "border-border"}`}>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
        <span className="flex size-8 items-center justify-center rounded-full bg-violet/15 text-violet">
          <Bot className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-mono font-semibold">{pa.operation}</span>
            <span className={chipClass(RISK_TONE[pa.riskCategory] ?? "ghost", "xs")}>{pa.riskCategory}</span>
            {pa.status !== "pending" ? <span className={`capitalize ${chipClass("ghost", "xs")}`}>{pa.status}</span> : null}
          </p>
          <p className="text-xs text-muted-foreground">
            requested by <span className="text-foreground/70">{requester}</span> · {relativeTime(pa.requestedAt)}
            {isPending ? <> · expires {relativeTime(pa.expiresAt)}</> : null}
            {reviewedBy ? (
              <>
                {" "}
                · reviewed by {reviewedBy} {pa.reviewedAt ? relativeTime(pa.reviewedAt) : ""}
              </>
            ) : null}
            {pa.status === "cancelled" && !pa.reviewedByUserId && pa.requestedByType === "agent" && pa.reviewNote !== "expired" ? (
              <>
                {" "}
                · cancelled by {requester} {pa.reviewedAt ? relativeTime(pa.reviewedAt) : ""}
              </>
            ) : null}
          </p>
        </div>
        <Button variant="ghost" size="xs" className="gap-1" onClick={() => setDetailsOpen((o) => !o)}>
          details <ChevronDown className={`size-3.5 transition-transform ${detailsOpen ? "rotate-180" : ""}`} />
        </Button>
        {isPending && isAdmin ? (
          <>
            <Button
              size="xs"
              className="gap-1 bg-success text-success-foreground hover:bg-success/85"
              disabled={approve.isPending}
              onClick={() => approve.mutate({ id: pa.id }, {
                onError: () => invalidateAfter(queryClient, "pendingAction.approve"),
              })}
            >
              <Check className="size-3.5" /> Approve
            </Button>
            <Button
              variant="outline"
              size="xs"
              className="gap-1 border-destructive/40 text-destructive hover:bg-destructive/10"
              onClick={() => setRejectOpen(true)}
            >
              <X className="size-3.5" /> Reject
            </Button>
          </>
        ) : null}
        {isPending && !isAdmin && canCancel ? (
          <Button variant="ghost" size="xs" onClick={() => cancel.mutate({ id: pa.id })}>
            Cancel
          </Button>
        ) : null}
      </div>

      {detailsOpen ? (
        <div className="grid gap-3 border-t border-border/60 px-4 py-3 md:grid-cols-2">
          <div>
            <p className="mb-1 text-xs font-semibold tracking-wider uppercase text-muted-foreground/70">Preview</p>
            {pa.previewOmittedBytes !== null && !full.data?.preview ? (
              <OmittedValue bytes={pa.previewOmittedBytes} query={full} />
            ) : (
              <pre className="max-h-48 overflow-auto rounded-lg bg-background p-2.5 font-mono text-xs text-foreground/70">
                {JSON.stringify(pa.preview ?? full.data?.preview ?? {}, null, 2)}
              </pre>
            )}
          </div>
          <div>
            <p className="mb-1 text-xs font-semibold tracking-wider uppercase text-muted-foreground/70">Stored input</p>
            {pa.inputOmittedBytes !== null && !full.data?.input ? (
              <OmittedValue bytes={pa.inputOmittedBytes} query={full} />
            ) : (
              <pre className="max-h-48 overflow-auto rounded-lg bg-background p-2.5 font-mono text-xs text-foreground/70">
                {JSON.stringify(pa.input ?? full.data?.input, null, 2)}
              </pre>
            )}
          </div>
          {pa.reviewNote ? (
            <p className="text-xs text-muted-foreground md:col-span-2">
              <span className="font-semibold">Review note:</span> {pa.reviewNote}
            </p>
          ) : null}
          {pa.result || pa.resultOmittedBytes !== null ? (
            <div className="md:col-span-2">
              <p className="mb-1 text-xs font-semibold tracking-wider uppercase text-muted-foreground/70">Result</p>
              {pa.resultOmittedBytes !== null && !full.data?.result ? (
                <OmittedValue bytes={pa.resultOmittedBytes} query={full} />
              ) : (
                <pre className="max-h-40 overflow-auto rounded-lg bg-background p-2.5 font-mono text-xs text-foreground/70">
                  {JSON.stringify(pa.result ?? full.data?.result, null, 2)}
                </pre>
              )}
            </div>
          ) : null}
          <p className="text-[11px] text-muted-foreground/60 md:col-span-2">
            Requested {formatDateTime(pa.requestedAt)} · id {pa.id}
          </p>
        </div>
      ) : null}

      <RejectModal open={rejectOpen} onClose={() => setRejectOpen(false)} id={pa.id} operation={pa.operation} />
    </div>
  );
}

/** Stands in for a large stored value while it loads, or when loading it failed. */
function OmittedValue({ bytes, query }: { bytes: number; query: UseQueryResult<PendingAction> }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg bg-background p-2.5 text-xs text-muted-foreground">
      {query.isFetching ? (
        <>
          <ButtonSpinner /> Loading {formatBytes(bytes)}…
        </>
      ) : (
        <>
          <span role="alert">Could not load this value ({formatBytes(bytes)}).</span>
          <Button variant="outline" size="xs" onClick={() => void query.refetch()}>
            Try again
          </Button>
        </>
      )}
    </div>
  );
}

function RejectModal({ open, onClose, id, operation }: { open: boolean; onClose(): void; id: string; operation: string }) {
  const [note, setNote] = useState("");
  const reject = useOp("pendingAction.reject", { successToast: "Rejected", onSuccess: onClose });
  return (
    <Modal open={open} onClose={onClose} title={`Reject ${operation}`}>
      <div className="space-y-3">
        <label className="block">
          <span className="mb-1 block text-xs text-muted-foreground">Note for the agent (optional)</span>
          <Textarea
            autoFocus
            className="min-h-20"
            placeholder="Why is this rejected? Agents can read this."
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" size="sm" disabled={reject.isPending} onClick={() => reject.mutate({ id, note: note.trim() || undefined })}>
            Reject
          </Button>
        </div>
      </div>
    </Modal>
  );
}
