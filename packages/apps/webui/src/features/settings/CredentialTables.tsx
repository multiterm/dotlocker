import { Table } from "@dotlocker/ui";
import type { ApiKeyRecord } from "~webui/lib/api";
import { credentialStatus, editableKey, keyReminder } from "~webui/features/access/keys";

interface Rows {
  rows: ApiKeyRecord[];
  now: number;
  onRevoke(record: ApiKeyRecord): void;
}

export function SessionTable({ rows, now, onRevoke, current }: Rows & { current: string }) {
  return (
    <section className="card p-0">
      <header className="border-b border-[var(--pl-line)] px-5 py-4">
        <h3 className="mb-0">Active sessions</h3>
        <p className="mb-0 mt-1 text-xs text-[var(--pl-muted)]">
          Revoke a browser session to require sign-in again.
        </p>
      </header>
      <div className="overflow-x-auto">
        <Table caption="Active sessions" className="mt-0 min-w-[760px] rounded-none border-0">
          <thead>
            <tr>
              <th>Identity</th>
              <th>Session</th>
              <th>Created</th>
              <th>Expires</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((session) => {
              const status = credentialStatus(session, now);
              return (
                <tr key={session.id}>
                  <td>{session.userEmail}</td>
                  <td>
                    <code>{session.id}</code>
                    {session.id === current && <div>This browser</div>}
                  </td>
                  <td>{new Date(session.createdAt).toLocaleString()}</td>
                  <td>
                    {session.expiresAt !== null
                      ? new Date(session.expiresAt).toLocaleString()
                      : "—"}
                  </td>
                  <td>
                    <span className="pill">{status}</span>
                    {status === "Active" &&
                      session.expiresAt !== null &&
                      session.expiresAt - now <= 15 * 60_000 && (
                        <div>Expires within 15 minutes. Sign in again soon.</div>
                      )}
                  </td>
                  <td>
                    <button
                      className="secondary inline"
                      disabled={status !== "Active"}
                      onClick={() => onRevoke(session)}
                    >
                      Revoke
                    </button>
                  </td>
                </tr>
              );
            })}
            {!rows.length && (
              <tr>
                <td colSpan={6} className="py-10 text-center text-[var(--pl-muted)]">
                  No active sessions found.
                </td>
              </tr>
            )}
          </tbody>
        </Table>
      </div>
    </section>
  );
}

interface KeyTableProps extends Rows {
  org: string;
  onCreate(): void;
  onEdit(record: ApiKeyRecord): void;
}

export function KeyTable({ org, rows, now, onCreate, onEdit, onRevoke }: KeyTableProps) {
  return (
    <section className="card p-0">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--pl-line)] px-5 py-4">
        <div>
          <h3 className="mb-0">API keys</h3>
          <p className="mb-0 mt-1 text-xs text-[var(--pl-muted)]">
            {rows.length} keys in {org}
          </p>
        </div>
        <button onClick={onCreate}>
          <span aria-hidden>+</span> Create API key
        </button>
      </header>
      <p className="px-5 text-xs text-[var(--pl-muted)]">
        Each standalone key grants explicit path and access rights. A write grant does not include
        read access.
      </p>
      <div className="overflow-x-auto">
        <Table caption="Standalone API keys" className="mt-0 min-w-[880px] rounded-none border-0">
          <thead>
            <tr>
              <th>Name</th>
              <th>Owner</th>
              <th>Key ID</th>
              <th>Grant scope</th>
              <th>Access rights</th>
              <th>Status</th>
              <th>Created</th>
              <th className="w-40 text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((key) => {
              const status = credentialStatus(key, now);
              const editable = editableKey(org, key);
              const reminder = keyReminder(key, now);
              return (
                <tr key={key.id}>
                  <td>
                    <b>{key.label || "Unnamed key"}</b>
                  </td>
                  <td>{key.userEmail ?? key.service ?? "Service"}</td>
                  <td>
                    <code>{key.id}</code>
                  </td>
                  <td>
                    {key.scopes.map((scope, index) => (
                      <code key={index} className="block">
                        {scope.path}
                      </code>
                    ))}
                  </td>
                  <td>
                    {key.scopes.map((scope, index) => (
                      <span key={index} className="pill capitalize">
                        {scope.access}
                      </span>
                    ))}
                  </td>
                  <td>
                    <span
                      className={`pill ${status === "Active" ? "text-[var(--pl-success)]" : "text-[var(--pl-subtle)]"}`}
                    >
                      {status}
                    </span>
                    {key.expiresAt !== null && (
                      <div>Expires {new Date(key.expiresAt).toLocaleDateString()}</div>
                    )}
                    {reminder && <div>{reminder}</div>}
                  </td>
                  <td>{new Date(key.createdAt).toLocaleDateString()}</td>
                  <td>
                    <div className="flex justify-end gap-2">
                      <button
                        className="secondary inline"
                        disabled={status !== "Active" || !editable}
                        title={
                          !editable
                            ? "Only user keys with a single subtree can be edited here."
                            : undefined
                        }
                        onClick={() => onEdit(key)}
                      >
                        Edit
                      </button>
                      <button
                        className="secondary inline"
                        disabled={status === "Revoked"}
                        onClick={() => onRevoke(key)}
                      >
                        Revoke
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
            {!rows.length && (
              <tr>
                <td colSpan={8} className="py-12 text-center text-[var(--pl-muted)]">
                  No API keys found.
                </td>
              </tr>
            )}
          </tbody>
        </Table>
      </div>
    </section>
  );
}
