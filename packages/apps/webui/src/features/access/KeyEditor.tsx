import type { TokenScope } from "@dotlocker/shared";
import { Switch } from "@dotlocker/ui";
import { useMutation } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { Dialog } from "~webui/components/Dialog";
import type { ApiKeyRecord, MeResponse } from "~webui/lib/api";
import { useSession } from "~webui/lib/session";
import { credentialStatus, editableKey, keyPath } from "./keys";

interface EditorProps {
  me: MeResponse;
  selected: ApiKeyRecord | null;
  refresh(): Promise<void>;
  onClose(): void;
}

export function KeyEditor({ me, selected, refresh, onClose }: EditorProps) {
  const { api } = useSession();
  const org = me.token.org;
  const [fields, setFields] = useState(() =>
    selected
      ? editableKey(org, selected)
      : {
          allRepos: false,
          repo: "",
          runtime: "",
          read: true,
          write: false,
        },
  );
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [issued, setIssued] = useState("");
  const update = useMutation({
    mutationFn: (input: { id: string; scopes: TokenScope[]; confirmed: boolean }) =>
      api.updateToken(input.id, input.scopes, input.confirmed),
    onSettled: refresh,
  });
  if (!fields || me.authority) return null;
  if (issued) return <IssuedKey value={issued} onClose={onClose} />;
  const { allRepos, repo, runtime, read, write } = fields;
  const busy = creating || update.isPending;
  const broad = write && (allRepos || !runtime);
  const preview = allRepos
    ? `${org}/**`
    : [org, repo || "<repository>", runtime, "**"].filter(Boolean).join("/");

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || (!read && !write)) return;
    setError("");
    const data = new FormData(event.currentTarget);
    const confirmed = broad && data.has("confirmBroadWrite");
    if (broad && !confirmed) return;
    let path: string;
    try {
      path = keyPath(org, allRepos, repo, runtime);
    } catch {
      setError("Choose a single repository and optional runtime.");
      return;
    }
    const scopes: TokenScope[] = [];
    if (read) scopes.push({ path, access: "read" });
    if (write) scopes.push({ path, access: "write" });
    if (selected) {
      if (credentialStatus(selected, Date.now()) !== "Active") {
        setError("This key is no longer active. Refresh credentials.");
        return;
      }
      update.mutate({ id: selected.id, scopes, confirmed }, { onSuccess: onClose });
      return;
    }
    // Never return a one-time value to a query or mutation cache. A response
    // arriving after this dialog unmounts cannot reopen it in another scope.
    setCreating(true);
    try {
      const expires = data.get("expires");
      const value = await api.createToken(me, {
        label: String(data.get("label")).trim(),
        scopes,
        confirmBroadWrite: confirmed,
        ...(expires ? { expiresSeconds: Number(expires) } : {}),
      });
      setIssued(value);
    } catch {
      setError("Could not verify issuance. Check the key list and your grants before retrying.");
    } finally {
      setCreating(false);
      void refresh();
    }
  }

  return (
    <Dialog title={selected ? "Edit API key permissions" : "Create API key"} onClose={onClose}>
      <form onSubmit={(event) => void save(event)}>
        {selected ? (
          <p>
            Update permissions for <b>{selected.label || selected.id}</b>. Changes apply immediately
            without rotating the key.
          </p>
        ) : (
          <>
            <p>Grant only the access required by this local configuration.</p>
            <label htmlFor="key-label">Name</label>
            <input
              id="key-label"
              name="label"
              required
              maxLength={256}
              defaultValue="local development"
            />
          </>
        )}
        <div className="mt-4">
          <Switch
            checked={allRepos}
            onCheckedChange={(value) => setFields({ ...fields, allRepos: value })}
            label="Organization-wide key"
            description={`Grant access across every repository and runtime in ${org}. Broad write requires an organization administrator.`}
          />
        </div>
        <div className="row">
          <div>
            <label htmlFor="key-repo">Repository</label>
            <input
              id="key-repo"
              required={!allRepos}
              disabled={allRepos}
              value={repo}
              onChange={(event) => setFields({ ...fields, repo: event.target.value })}
            />
          </div>
          <div>
            <label htmlFor="key-runtime">Runtime (optional)</label>
            <input
              id="key-runtime"
              disabled={allRepos}
              value={runtime}
              placeholder="All runtimes"
              onChange={(event) => setFields({ ...fields, runtime: event.target.value })}
            />
          </div>
        </div>
        <fieldset className="mt-4 grid gap-2 border-0 p-0">
          <legend>Access rights</legend>
          <Switch
            checked={read}
            onCheckedChange={(value) => setFields({ ...fields, read: value })}
            label="Read"
            description="Download files, resolve runtimes, and inspect version history."
          />
          <Switch
            checked={write}
            onCheckedChange={(value) => setFields({ ...fields, write: value })}
            label="Write"
            description="Upload files, publish runtime versions, and update heads."
          />
        </fieldset>
        {broad && (
          <label key={JSON.stringify([allRepos, repo, runtime])}>
            <input type="checkbox" name="confirmBroadWrite" required /> I confirm write access
            across {allRepos ? `all repositories in ${org}` : `every runtime in ${org}/${repo}`}.
          </label>
        )}
        {!selected && (
          <>
            <label htmlFor="key-expiry">Expiration</label>
            <select id="key-expiry" name="expires" defaultValue="2592000">
              <option value="86400">1 day</option>
              <option value="604800">7 days</option>
              <option value="2592000">30 days</option>
              <option value="7776000">90 days</option>
              <option value="">Never</option>
            </select>
          </>
        )}
        <div className="mt-4 rounded-[var(--pl-radius-xs)] border border-[var(--pl-line)] bg-[var(--pl-surface)] p-3 text-xs text-[var(--pl-muted)]">
          Grant: <code>{preview}</code> ·{" "}
          <b>
            {[read && "read", write && "write"].filter(Boolean).join(" + ") ||
              "no permissions selected"}
          </b>
        </div>
        {(error || update.isError) && (
          <p role="alert">
            {error ||
              "Could not update permissions. Check the scope and the owner’s current grants."}
          </p>
        )}
        <div className="actions justify-end border-t border-[var(--pl-line)] pt-4">
          <button type="button" className="secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={busy || (!read && !write)}>
            {busy ? "Saving…" : selected ? "Save permissions" : "Create API key"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function IssuedKey({ value, onClose }: { value: string; onClose(): void }) {
  const [notice, setNotice] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setNotice("Copied");
    } catch {
      setNotice("Clipboard unavailable. Select the key and copy it manually.");
    }
  }
  return (
    <Dialog title="API key created" onClose={onClose}>
      <p>Copy this API key now. It will not be shown again.</p>
      <label htmlFor="created-key">API key</label>
      <textarea
        id="created-key"
        readOnly
        rows={3}
        className="w-full resize-none font-mono text-xs"
        value={value}
      />
      <p className="text-xs text-[var(--pl-muted)]">
        Use it locally as <code>DOTLOCKER_TOKEN</code>. No username or password is required.
      </p>
      {notice && <p role="status">{notice}</p>}
      <div className="actions justify-end border-t border-[var(--pl-line)] pt-4">
        <button className="secondary" onClick={() => void copy()}>
          Copy API key
        </button>
        <button onClick={onClose}>Done</button>
      </div>
    </Dialog>
  );
}
