import { createRoute, Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { runtimeKey } from "~webui/lib/runtime-queries";
import { Skeleton } from "@dotlocker/ui";
import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { AppRoute } from "./app";
import { useSession } from "~webui/lib/session";
import type { AuditEntry } from "~webui/lib/api";

export const OverviewRoute = createRoute({
  getParentRoute: () => AppRoute,
  path: "/",
  component: OverviewPage,
});
const action =
  "inline-flex min-h-9 items-center justify-center rounded-[var(--pl-radius-xs)] border px-3.5 py-2 text-sm font-semibold no-underline transition-colors";

function ActivityChart({ events }: { events: AuditEntry[] }) {
  const points = useMemo(() => {
    const now = Date.now(),
      day = 86_400_000;
    return Array.from({ length: 14 }, (_, index) => {
      const start = now - (13 - index) * day;
      return {
        label: new Date(start).toLocaleDateString(undefined, { month: "short", day: "numeric" }),
        count: events.filter((event) => event.ts && event.ts >= start && event.ts < start + day)
          .length,
      };
    });
  }, [events]);
  return (
    <section className="card overflow-hidden">
      <div className="flex items-start justify-between">
        <div>
          <h3>Activity trend</h3>
          <p className="muted">Organization events over the last 14 days.</p>
        </div>
        <span className="pill">{events.length} events</span>
      </div>
      <div className="mt-5 h-48 w-full" role="img" aria-label="14 day activity line chart">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={points} margin={{ top: 8, right: 8, bottom: 0, left: -24 }}>
            <CartesianGrid vertical={false} stroke="var(--pl-line)" strokeDasharray="3 3" />
            <XAxis
              dataKey="label"
              axisLine={false}
              tickLine={false}
              tick={{ fill: "var(--pl-subtle)", fontSize: 10 }}
              interval="preserveStartEnd"
            />
            <YAxis
              allowDecimals={false}
              axisLine={false}
              tickLine={false}
              tick={{ fill: "var(--pl-subtle)", fontSize: 10 }}
              width={42}
            />
            <Tooltip
              cursor={{ stroke: "var(--pl-line)" }}
              contentStyle={{
                background: "var(--pl-elevated)",
                border: "1px solid var(--pl-line)",
                borderRadius: "var(--pl-radius-xs)",
                color: "var(--pl-text)",
                fontSize: 12,
              }}
              formatter={(value) => [value, "Events"]}
            />
            <Line
              type="monotone"
              dataKey="count"
              name="Events"
              stroke="var(--pl-primary)"
              strokeWidth={2}
              dot={{ r: 2, fill: "var(--pl-primary)", strokeWidth: 0 }}
              activeDot={{ r: 4, fill: "var(--pl-primary)", stroke: "var(--pl-elevated)" }}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </section>
  );
}

function OverviewPage() {
  const session = useSession();
  const email = session.me?.identityEmail ?? session.me?.token.userEmail ?? "Loading…";
  const grantCount = session.me?.grants.length ?? 0,
    orgCount = session.me?.orgs.length ?? 0,
    expiresAt = session.me?.token.expiresAt;
  const { api, org, me } = session;
  const scoped = me?.authority === "tenancy";
  const overview = useQuery({
    queryKey: [...runtimeKey(org), "overview", me?.token.id],
    enabled: !!me && me.token.org === org,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const [fileResult, keyResult, auditResult] = await Promise.allSettled([
        api.files(org, undefined, undefined, undefined, signal),
        api.tokens(me, signal),
        api.audit(org, 500, signal),
      ]);
      const files = fileResult.status === "fulfilled" ? fileResult.value.files : undefined;
      const keys =
        keyResult.status === "fulfilled"
          ? scoped
            ? keyResult.value.sessions
            : keyResult.value.tokens
          : undefined;
      return {
        files: files?.length,
        storage: files?.reduce((total, file) => total + file.size, 0),
        keys: keys?.filter(
          (key) => key.revokedAt === null && (key.expiresAt === null || key.expiresAt > Date.now()),
        ).length,
        events: auditResult.status === "fulfilled" ? auditResult.value.audit : undefined,
      };
    },
  });
  const loading = overview.isPending;
  const metrics = overview.data;
  return (
    <div className="grid gap-5">
      <div className="grid cols-3">
        <section className="card">
          <p className="mb-3 mt-0 text-[10px] font-bold uppercase tracking-[.11em] text-[var(--pl-subtle)]">
            Active identity
          </p>
          <div className="truncate text-lg font-semibold">{email}</div>
          <p className="mb-0 mt-1 text-xs text-[var(--pl-muted)]">
            {scoped ? "Keyname sign-in identity" : "Standalone account"}
          </p>
        </section>
        <section className="card">
          <p className="mb-3 mt-0 text-[10px] font-bold uppercase tracking-[.11em] text-[var(--pl-subtle)]">
            Access
          </p>
          <div className="text-3xl font-semibold">{grantCount}</div>
          <p className="mb-0 mt-1 text-xs text-[var(--pl-muted)]">
            verified grants in {org} · {orgCount} accessible organization{orgCount === 1 ? "" : "s"}
          </p>
        </section>
        <section className="card">
          <p className="mb-3 mt-0 text-[10px] font-bold uppercase tracking-[.11em] text-[var(--pl-subtle)]">
            Session
          </p>
          <div className="flex items-center gap-2 text-lg font-semibold">
            <span className="h-2 w-2 rounded-full bg-[var(--pl-success)] pl-pulse" /> Active
          </div>
          <p className="mb-0 mt-1 text-xs text-[var(--pl-muted)]">
            {expiresAt
              ? `Expires ${new Date(expiresAt).toLocaleString()}`
              : "Managed securely by dot.locker"}
          </p>
        </section>
      </div>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {[
          ["Visible files", metrics?.files],
          ["Visible bytes", metrics?.storage?.toLocaleString()],
          [scoped ? "Active sessions" : "Active API keys", metrics?.keys],
          ["Recent events", metrics?.events?.length],
        ].map(([label, value], index) => (
          <section
            key={label}
            className="card pl-card-enter"
            style={{ animationDelay: `${index * 45}ms` }}
          >
            <p className="mb-2 mt-0 text-[10px] font-bold uppercase text-[var(--pl-subtle)]">
              {label}
            </p>
            {loading ? (
              <Skeleton className="h-8 w-20" />
            ) : (
              <div className="text-2xl font-semibold">{value ?? "Unavailable"}</div>
            )}
          </section>
        ))}
      </div>
      {loading ? (
        <Skeleton className="h-64 rounded-[var(--pl-radius-sm)]" />
      ) : (
        metrics?.events && <ActivityChart events={metrics.events} />
      )}
      <div className="grid cols-2">
        <section className="card">
          <h3>Workspace</h3>
          <p className="muted">
            Dotlocker isolates files by organization, repository, and runtime while preserving an
            audit trail.
          </p>
          <dl className="mt-5 grid gap-3 text-sm">
            <div className="flex justify-between border-b border-[var(--pl-line)] pb-3">
              <dt className="text-[var(--pl-muted)]">Organization</dt>
              <dd className="m-0 font-semibold">{session.org}</dd>
            </div>
            <div className="flex justify-between border-b border-[var(--pl-line)] pb-3">
              <dt className="text-[var(--pl-muted)]">Identity provider</dt>
              <dd className="m-0 font-semibold">{scoped ? "Keyname" : "Standalone"}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-[var(--pl-muted)]">API connection</dt>
              <dd className="m-0 font-semibold">{session.server || "Same origin"}</dd>
            </div>
          </dl>
        </section>
        <section className="card">
          <h3>Quick actions</h3>
          <p className="muted">Manage runtime files, credentials, releases, or activity.</p>
          <div className="mt-5 grid gap-2 sm:grid-cols-2">
            <Link
              to="/files"
              className={`${action} border-[var(--pl-primary)] bg-[var(--pl-primary)] text-[var(--pl-bg)]`}
            >
              Open files →
            </Link>
            <Link
              to="/settings/api-keys"
              className={`${action} border-[var(--pl-line)] bg-[var(--pl-surface)] text-[var(--pl-text)]`}
            >
              {scoped ? "Review sessions" : "Manage API keys"}
            </Link>
            <Link
              to="/releases"
              className={`${action} border-[var(--pl-line)] bg-[var(--pl-surface)] text-[var(--pl-text)]`}
            >
              Runtime releases
            </Link>
            <Link
              to="/logs"
              className={`${action} border-[var(--pl-line)] bg-[var(--pl-surface)] text-[var(--pl-text)]`}
            >
              View admin logs
            </Link>
          </div>
        </section>
      </div>
    </div>
  );
}
