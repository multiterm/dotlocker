import { useRef, useState } from "react";
import { Dialog } from "~webui/components/Dialog";
import type { FileRecord } from "~webui/lib/api";
import { useRuntimeInventory } from "~webui/lib/runtime-queries";
import { useSession } from "~webui/lib/session";
import { prepareUploads } from "./uploads";
import type { DraftControls, DraftReview } from "./useFileActions";

type Props = DraftControls & {
  review: Extract<DraftReview, { kind: "upload" }>;
  files: FileRecord[];
};

export function UploadDialog({ review, files, busy, error, onClose, submit }: Props) {
  const { api, org } = useSession();
  const inventory = useRuntimeInventory();
  const choices = inventory.isSuccess ? inventory.data : [];
  const repository = useRef<HTMLInputElement>(null);
  const [repo, setRepo] = useState(review.repo);
  const [runtime, setRuntime] = useState(review.runtime);
  const [path, setPath] = useState("");
  const [selection, setSelection] = useState<File[]>([]);
  const [progress, setProgress] = useState(0);

  async function upload(signal: AbortSignal): Promise<void | false> {
    setProgress(0);
    const queue = await prepareUploads(
      api,
      { org, repo: repo.trim(), runtime: runtime.trim() },
      selection,
      path,
      files,
      signal,
    );
    signal.throwIfAborted();
    if (
      queue.some((item) => item.expected) &&
      !window.confirm("Replace the selected existing draft files and revoke any public links?")
    )
      return false;
    for (const [index, item] of queue.entries()) {
      signal.throwIfAborted();
      await api.upload(item.path, item.body, item.expected, item.managed, signal);
      if (!signal.aborted) setProgress(Math.round(((index + 1) / queue.length) * 100));
    }
  }

  return (
    <Dialog title="Add draft file" initialFocusRef={repository} busy={busy} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit(upload);
        }}
      >
        <p className="mt-0 text-sm text-[var(--pl-muted)]">
          Select or enter a runtime in {org}. Write access is checked before upload. Encrypt
          configuration locally; never select private keys.
        </p>
        <fieldset disabled={busy}>
          <div className="row">
            <div>
              <label htmlFor="upload-repo">Repository</label>
              <input
                ref={repository}
                id="upload-repo"
                list="verified-repos"
                required
                value={repo}
                onChange={(event) => {
                  setRepo(event.target.value);
                  setRuntime("");
                }}
              />
              <datalist id="verified-repos">
                {[...new Set(choices.map((s) => s.repo))].map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
            </div>
            <div>
              <label htmlFor="upload-runtime">Runtime</label>
              <input
                id="upload-runtime"
                list="verified-runtimes"
                required
                value={runtime}
                onChange={(event) => setRuntime(event.target.value)}
              />
              <datalist id="verified-runtimes">
                {choices
                  .filter((s) => s.repo === repo)
                  .map((s) => (
                    <option key={s.runtime} value={s.runtime} />
                  ))}
              </datalist>
            </div>
          </div>
          <label htmlFor="remote-path">Remote path</label>
          <input
            id="remote-path"
            value={path}
            onChange={(event) => setPath(event.target.value)}
            placeholder="Defaults to the local filename"
          />
          <label htmlFor="local-file">File</label>
          <input
            id="local-file"
            type="file"
            multiple
            required
            onChange={(event) => setSelection(Array.from(event.target.files ?? []))}
          />
          <p className="text-xs text-[var(--pl-muted)]">
            Select multiple files to upload them as a queue. The remote path override applies only
            to a single file.
          </p>
        </fieldset>
        {busy && (
          <div className="mt-3" role="status">
            <div className="h-2 overflow-hidden rounded bg-[var(--pl-surface-2)]">
              <div
                className="h-full bg-[var(--pl-primary)] transition-all"
                style={{ width: `${progress}%` }}
              />
            </div>
            <p className="mt-1 text-xs text-[var(--pl-muted)]">Uploading {progress}%</p>
          </div>
        )}
        {error && (
          <p role="alert" className="err mt-3 text-xs">
            {error}
          </p>
        )}
        <div className="actions justify-end border-t border-[var(--pl-line)] pt-4">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={!selection.length || busy}>
            {busy
              ? "Uploading…"
              : `Upload ${selection.length || ""} file${selection.length === 1 ? "" : "s"}`}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
