import { useQuery } from "@tanstack/react-query";
import { Bot, Copy, ShieldOff } from "lucide-react";
import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import type { McpClient, User } from "@mcpsuite/core/domain";
import { clampScopes, roleAtLeast, type Role } from "@mcpsuite/core/policy";
import { opQuery, useOp } from "~/lib/api.ts";
import { chipClass } from "~/lib/colors.ts";
import { relativeTime } from "~/lib/format.ts";
import { whoamiQuery } from "~/routes/__root.tsx";
import {
  EmptyState,
  PageHeader,
  SectionCard,
  Spinner,
} from "~/components/ui.tsx";
import { Button } from "~/components/ui/button.tsx";

const DEFAULT_ORIGIN = "http://localhost:2222";

/**
 * The web process serves `/mcp` itself, so the page's own origin is an address
 * the user already reaches. The server render cannot know it, and shows the
 * default until the page hydrates.
 */
function useMcpUrl(): string {
  const origin = useSyncExternalStore(
    () => () => {},
    () => window.location.origin,
    () => DEFAULT_ORIGIN,
  );
  return `${origin}/mcp`;
}

async function copyAddress(url: string): Promise<void> {
  try {
    // Browsers leave the clipboard out on plain HTTP, except on localhost.
    await navigator.clipboard.writeText(url);
    toast.success("Address copied");
  } catch {
    toast.error("Could not copy. Select the address and copy it yourself.", {
      duration: 6000,
    });
  }
}

function ConnectCard() {
  const mcpUrl = useMcpUrl();
  return (
    <SectionCard
      title="Connect an app"
      subtitle="For apps that support remote MCP servers and OAuth with Client ID Metadata Documents."
    >
      <div className="space-y-4">
        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">
            MCP server address
          </p>
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background p-2 pl-3">
            <code className="min-w-0 flex-1 font-mono text-xs wrap-anywhere">
              {mcpUrl}
            </code>
            <Button
              variant="outline"
              size="xs"
              className="gap-1"
              aria-label="Copy MCP server address"
              onClick={() => copyAddress(mcpUrl)}
            >
              <Copy className="size-3.5" aria-hidden /> Copy
            </Button>
          </div>
        </div>
        <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground marker:font-semibold marker:text-foreground">
          <li>Add this address to your app as a remote (HTTP) MCP server.</li>
          <li>
            When your browser opens this CRM, sign in, check the app and the
            access it asks for, and select Allow.
          </li>
          <li>
            The app appears on this page. To disconnect it, select Revoke.
          </li>
        </ol>
        <p className="text-xs text-muted-foreground">
          Risky actions, such as deletes and bulk changes, wait in Approvals for
          a person to review.
        </p>
        <p className="text-xs text-muted-foreground">
          A localhost address works only for apps on the same computer as the
          CRM. Cloud apps need a public HTTPS address, set on the server as{" "}
          <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">
            MCPSUITE_BASE_URL
          </code>
          .
        </p>
      </div>
    </SectionCard>
  );
}

export function AgentsPage() {
  const auth = useQuery(whoamiQuery).data;
  const myRole = (auth?.role ?? "viewer") as Role;
  const isAdmin = roleAtLeast(myRole, "admin");
  const canConnect = roleAtLeast(myRole, "member");
  const clients = useQuery({
    ...opQuery<McpClient[]>("mcpClient.list"),
    enabled: canConnect,
  });
  // Admins see everyone's apps, so they need the owners' names and roles.
  const users = useQuery({ ...opQuery<User[]>("user.list"), enabled: isAdmin });
  const revoke = useOp("mcpClient.revoke", { successToast: "Access revoked" });
  const reduce = useOp("mcpClient.update", { successToast: "Access reduced" });

  const ownerOf = (client: McpClient): Owner => {
    if (auth?.user && client.createdByUserId === auth.user.id)
      return { label: "You", role: myRole };
    const user = users.data?.find((u) => u.id === client.createdByUserId);
    if (user) return { label: user.name, role: user.role };
    return { label: "Unknown user", missing: users.data !== undefined };
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Agents"
        subtitle="Apps that work in this CRM for a user. An app can never do more than its owner can."
      />

      {canConnect ? <ConnectCard /> : null}

      {!canConnect ? (
        <EmptyState
          icon={<Bot className="size-10 text-foreground/20" />}
          title="Viewers cannot connect apps"
          hint="Ask an admin to change your role if you need to connect one."
        />
      ) : clients.data ? (
        clients.data.length === 0 ? (
          <EmptyState
            icon={<Bot className="size-10 text-foreground/20" />}
            title="No connected apps"
            hint="An app appears here after you select Allow."
          />
        ) : (
          <div className="space-y-3">
            {clients.data.map((c) => (
              <ClientCard
                key={c.id}
                client={c}
                owner={ownerOf(c)}
                canManage={isAdmin || c.createdByUserId === auth?.user?.id}
                reducing={reduce.isPending}
                onRemove={(scope) => {
                  if (
                    confirm(
                      `Remove ${scope} access from "${c.name}"? This takes effect immediately. To restore it, the app must be connected again.`,
                    )
                  )
                    reduce.mutate({ id: c.id, scopes: [OTHER_SCOPE[scope]] });
                }}
                onRevoke={() => {
                  if (
                    confirm(
                      `Revoke "${c.name}"? Its access stops immediately.`,
                    )
                  )
                    revoke.mutate({ id: c.id });
                }}
              />
            ))}
          </div>
        )
      ) : clients.isError ? (
        <EmptyState
          title="Could not load connected apps"
          hint="Reload the page to try again."
        />
      ) : (
        <Spinner />
      )}
    </div>
  );
}

type AccessScope = "read" | "write";

/** The permission an app keeps when the other is removed. */
const OTHER_SCOPE: Record<AccessScope, AccessScope> = {
  write: "read",
  read: "write",
};

/**
 * What can be removed from an app with both permissions. The server accepts only
 * a remainder that the owner's current role allows.
 */
function removableScopes(client: McpClient, role: Role): AccessScope[] {
  if (!client.scopes.includes("read") || !client.scopes.includes("write"))
    return [];
  return (["write", "read"] as const).filter(
    (scope) => clampScopes([OTHER_SCOPE[scope]], role).length > 0,
  );
}

interface Owner {
  label: string;
  /** Unknown while the user list loads, or when the owner is gone. */
  role?: Role;
  missing?: boolean;
}

function ClientCard({
  client: c,
  owner,
  canManage,
  reducing,
  onRemove,
  onRevoke,
}: {
  client: McpClient;
  owner: Owner;
  canManage: boolean;
  /** A permission is being removed, from this app or another. */
  reducing: boolean;
  onRemove(scope: AccessScope): void;
  onRevoke(): void;
}) {
  const removable =
    !c.revokedAt && canManage && owner.role
      ? removableScopes(c, owner.role)
      : [];
  return (
    <div
      className={`rounded-xl border border-border bg-card p-4 ${c.revokedAt ? "opacity-55" : ""}`}
    >
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex size-9 items-center justify-center rounded-full bg-violet/15 text-violet">
          <Bot className="size-4.5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold wrap-anywhere">
            {c.name}
            {c.revokedAt ? (
              <span className={`ml-2 ${chipClass("ghost", "xs")}`}>
                revoked
              </span>
            ) : owner.missing ? (
              <span className={`ml-2 ${chipClass("warning", "xs")}`}>
                no access, owner missing
              </span>
            ) : null}
          </p>
          <p className="text-xs text-muted-foreground wrap-anywhere">
            {`Owner: ${owner.label} · ${c.lastUsedAt ? `Last used ${relativeTime(c.lastUsedAt)}` : "Never used"}`}
          </p>
        </div>
        {!c.revokedAt && canManage ? (
          <Button
            variant="outline"
            size="xs"
            className="gap-1 border-destructive/40 text-destructive hover:bg-destructive/10"
            aria-label={`Revoke ${c.name}`}
            onClick={onRevoke}
          >
            <ShieldOff className="size-3.5" aria-hidden /> Revoke
          </Button>
        ) : null}
      </div>
      {!c.revokedAt && owner.role ? (
        <Access client={c} role={owner.role} />
      ) : null}
      {removable.length > 0 ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {removable.map((scope) => (
            <Button
              key={scope}
              variant="outline"
              size="xs"
              aria-label={`Remove ${scope} from ${c.name}`}
              disabled={reducing}
              onClick={() => onRemove(scope)}
            >
              {`Remove ${scope}`}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** What the app can do now: what the user allowed, within the owner's current role. */
function Access({ client, role }: { client: McpClient; role: Role }) {
  const scopes = clampScopes(client.scopes, role).filter(
    (s) => s === "read" || s === "write",
  );
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span>Access:</span>
      {scopes.length > 0 ? (
        <>
          {scopes.map((s) => (
            <span key={s} className={chipClass("ghost", "xs")}>
              {s}
            </span>
          ))}
          <span>Risky actions require review.</span>
        </>
      ) : (
        <span>none with the owner's current role</span>
      )}
    </div>
  );
}
