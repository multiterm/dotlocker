import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Dialog } from "~webui/components/Dialog";
import { KeyEditor } from "~webui/features/access/KeyEditor";
import { credentialStatus } from "~webui/features/access/keys";
import type { ApiKeyRecord, MeResponse } from "~webui/lib/api";
import { useSession } from "~webui/lib/session";
import { KeyTable, SessionTable } from "./CredentialTables";

export function Credentials() {
  const { api, org, me } = useSession();
  const client = useQueryClient();
  const queryKey = ["credentials", org, me?.token.id];
  const listing = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.tokens(me, signal),
    enabled: !!me && me.token.org === org,
    gcTime: 0,
  });
  if (!me || me.token.org !== org) return null;
  const refresh = () => client.invalidateQueries({ queryKey, exact: true });
  return (
    <>
      <section className="card">
        {me.authority && (
          <>
            <h3>Project API keys</h3>
            <p>
              Project keys are managed in Dotlocker’s application namespace in Tenancy. This page
              can revoke your browser sessions, not issue keys or grant membership.
            </p>
            <p>
              Review key expiry in Tenancy. Verify a replacement on the same runtime before revoking
              the previous key.
            </p>
          </>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span>
            Credentials visible to you in <b>{org}</b>
          </span>
          <button
            className="secondary"
            disabled={listing.isFetching}
            onClick={() => void refresh()}
          >
            Refresh credentials
          </button>
        </div>
      </section>
      {listing.isSuccess ? (
        <VerifiedCredentials
          me={me}
          {...listing.data}
          refresh={refresh}
          refreshing={listing.isFetching}
        />
      ) : (
        <section className="card">
          <h3>Active sessions</h3>
          {listing.isError ? (
            <p role="alert">
              Could not verify API keys and sessions. Check your access and refresh credentials.
            </p>
          ) : (
            <p role="status">Checking credentials…</p>
          )}
        </section>
      )}
    </>
  );
}

type Review =
  | { kind: "create" }
  | { kind: "edit" | "revoke-key" | "revoke-session"; row: ApiKeyRecord };

interface VerifiedProps {
  me: MeResponse;
  sessions: ApiKeyRecord[];
  tokens: ApiKeyRecord[];
  refresh(): Promise<void>;
  refreshing: boolean;
}

// Keep selections and one-time displays inside the verified subtree: a denied
// refresh unmounts them even though Query may retain the last successful data.
function VerifiedCredentials({ me, sessions, tokens, refresh, refreshing }: VerifiedProps) {
  const { api, logout } = useSession();
  const [review, setReview] = useState<Review | null>(null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const revoke = useMutation({
    mutationFn: (id: string) => api.revokeToken(id),
    onSettled: (_data, error, id) => {
      if (error || id !== me.token.id) return refresh();
    },
  });
  function confirm(id: string) {
    if (revoke.isPending || refreshing) return;
    revoke.mutate(id, {
      onSuccess: () => {
        if (id !== me.token.id) return;
        logout();
        location.replace("/login");
      },
      onSettled: () => setReview(null),
    });
  }
  const session = review?.kind === "revoke-session";
  const selected = review && "row" in review ? review.row : null;
  const current = selected && (session ? sessions : tokens).includes(selected);
  const close = () => setReview(null);
  const title = session ? "Revoke session" : "Revoke API key";
  return (
    <>
      {revoke.isError && (
        <p role="alert">
          Could not revoke this credential. Review the refreshed list before retrying.
        </p>
      )}
      {refreshing || revoke.isPending ? (
        <p role="status">Checking credentials…</p>
      ) : (
        <>
          {!me.authority && (
            <KeyTable
              org={me.token.org}
              rows={tokens}
              now={now}
              onCreate={() => setReview({ kind: "create" })}
              onEdit={(row) => setReview({ kind: "edit", row })}
              onRevoke={(row) => setReview({ kind: "revoke-key", row })}
            />
          )}
          <SessionTable
            rows={sessions}
            now={now}
            current={me.token.id}
            onRevoke={(row) => setReview({ kind: "revoke-session", row })}
          />
        </>
      )}
      {!me.authority && (review?.kind === "create" || (review?.kind === "edit" && current)) && (
        <KeyEditor me={me} selected={selected} onClose={close} refresh={refresh} />
      )}
      {selected && current && review?.kind !== "edit" && (
        <Dialog title={title} onClose={close}>
          <p>
            Revoke <b>{session ? selected.userEmail : selected.label || "Unnamed key"}</b> (
            <code>{selected.id}</code>)?{" "}
            {session
              ? "That browser will need to sign in again."
              : "Local configurations using this key will immediately lose access."}
          </p>
          <div className="actions justify-end border-t border-[var(--pl-line)] pt-4">
            <button className="secondary" onClick={close}>
              Cancel
            </button>
            <button
              className="danger"
              disabled={
                revoke.isPending ||
                refreshing ||
                (session && credentialStatus(selected, now) !== "Active")
              }
              onClick={() => confirm(selected.id)}
            >
              {revoke.isPending ? "Revoking…" : title}
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}
