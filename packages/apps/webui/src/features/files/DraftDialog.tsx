import { useRef, useState } from "react";
import { Dialog } from "~webui/components/Dialog";
import { useSession } from "~webui/lib/session";
import type { DraftControls, DraftReview } from "./useFileActions";

type Props = DraftControls & { review: Exclude<DraftReview, { kind: "upload" }> };

export function DraftDialog({ review, busy, onClose, error, submit }: Props) {
  const { api } = useSession();
  const { file } = review;
  const cancel = useRef<HTMLButtonElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const editing = review.kind === "edit";
  const [text, setText] = useState(editing ? review.original : "");

  return (
    <Dialog
      title={editing ? `Edit draft: ${file.relPath}` : "Delete draft file"}
      initialFocusRef={editing ? editor : cancel}
      busy={busy}
      onClose={onClose}
    >
      {editing ? (
        <>
          <p className="mt-0 text-xs text-[var(--pl-muted)]">
            <code>
              {file.repo}/{file.runtime}
            </code>{" "}
            · {text.length} characters ·{" "}
            {text === review.original
              ? "No changes"
              : `${Math.abs(text.length - review.original.length)} character length change`}
          </p>
          {/(^|[-_.])(prod|production)([-_.]|$)/i.test(file.runtime) && (
            <div className="mb-3 rounded-[var(--pl-radius-xs)] border border-[var(--pl-warning)]/50 bg-[var(--pl-warning)]/5 p-3 text-xs">
              Production runtime: review the change and create an immutable runtime release after
              saving.
            </div>
          )}
          <textarea
            ref={editor}
            aria-label="Draft contents"
            spellCheck={false}
            readOnly={busy}
            rows={18}
            className="w-full resize-y rounded-[var(--pl-radius-xs)] border border-[var(--pl-line)] bg-[var(--pl-bg)] p-3 font-mono text-xs text-[var(--pl-text)] focus:border-[var(--pl-primary)]"
            value={text}
            onChange={(event) => setText(event.target.value)}
          />
        </>
      ) : (
        <>
          <p className="mt-0 text-sm text-[var(--pl-muted)]">
            Remove this draft and revoke any public link? Published versions remain available.
          </p>
          <div className="rounded-[var(--pl-radius-xs)] border border-[var(--pl-line)] bg-[var(--pl-surface)] p-3">
            <code className="text-xs text-[var(--pl-text)]">{file.path}</code>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="err mt-3 text-xs">
          {error}
        </p>
      )}
      <div className="actions justify-end border-t border-[var(--pl-line)] pt-4">
        <button ref={cancel} className="secondary" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        {editing ? (
          <button
            disabled={busy || text === review.original}
            onClick={() =>
              void submit((signal) =>
                api.upload(
                  file.path,
                  new TextEncoder().encode(text).buffer,
                  file.sha256,
                  !!file.managed,
                  signal,
                ),
              )
            }
          >
            {busy ? "Saving…" : "Save draft"}
          </button>
        ) : (
          <button
            className="danger"
            disabled={busy}
            onClick={() => void submit((signal) => api.deleteFile(file, signal))}
          >
            {busy ? "Deleting…" : "Delete file"}
          </button>
        )}
      </div>
    </Dialog>
  );
}
