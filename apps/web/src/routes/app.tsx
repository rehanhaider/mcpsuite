import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Outlet, redirect, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { AppShell } from "~/components/AppShell.tsx";
import { useAccessExpired } from "~/lib/access-expiry.ts";
import { safeLoginRedirect } from "~/lib/login-redirect.ts";
import { whoamiQuery } from "~/routes/__root.tsx";

export const Route = createFileRoute("/app")({
  beforeLoad: async ({ context, location }) => {
    const auth = await context.queryClient.ensureQueryData(whoamiQuery);
    if (!auth) {
      throw redirect({
        to: "/login",
        search: { redirect: safeLoginRedirect(location.href) },
      });
    }
    return { auth };
  },
  component: AppLayout,
});

function AppLayout() {
  const { auth: loadedAuth } = Route.useRouteContext();
  const router = useRouter();
  const { data, refetch } = useQuery(whoamiQuery);
  // null means signed out; only a missing answer falls back to the loaded one.
  const auth = data === undefined ? loadedAuth : data;
  const signedOut = auth === null;
  const expired = useAccessExpired(auth?.workspace.id, auth?.access, refetch);

  // Runs `beforeLoad` again, which redirects to the login page.
  useEffect(() => {
    if (signedOut) void router.invalidate();
  }, [signedOut, router]);

  if (signedOut) return null;
  // Hosted access gate: a locked workspace renders only the notice — no
  // sidebar, no routes, no CRM data (the server refuses operations anyway).
  // Expiry locks an open page at once, without waiting for the server.
  if (expired || auth?.access?.mode === "locked") return <WorkspaceLocked />;
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}

function WorkspaceLocked() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-3 px-6 text-center">
      <h1 className="text-xl font-semibold text-foreground">
        This workspace is locked
      </h1>
      <p className="max-w-md text-sm text-muted-foreground">
        Access is currently paused by your hosting provider. Your CRM data is
        safe and unchanged, and everything will be right where you left it once
        access is restored.
      </p>
      <a
        href="/account"
        className="mt-2 inline-flex h-8 items-center rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/85"
      >
        Manage your account
      </a>
    </main>
  );
}
