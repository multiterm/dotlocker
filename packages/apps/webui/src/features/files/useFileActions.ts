import { InvalidPathError } from "@dotlocker/shared";
import { useMutation } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { canShareFile, type FileRecord, type FileView } from "~webui/lib/api";
import { DotlockerApiError, errorMessage } from "~webui/lib/errors";
import { useSession } from "~webui/lib/session";

export type DraftReview =
  | { kind: "upload"; repo: string; runtime: string }
  | { kind: "edit"; file: FileRecord; original: string }
  | { kind: "delete"; file: FileRecord };

const failures = {
  edit: "Could not save file.",
  delete: "Could not delete file.",
  upload: "Upload stopped. Earlier files in the queue may have been saved as drafts.",
};

function failure(message: string, reason: unknown) {
  // Do not echo a browser exception, an unparsed response, or any draft bytes.
  return reason instanceof DotlockerApiError || reason instanceof InvalidPathError
    ? `${message} ${errorMessage(reason)}`
    : `${message} Check access and refresh the file list.`;
}

// The route keys this hook by session, organization and revision. Only metadata
// enters Query; file bodies, the editor and upload callbacks stay in this subtree.
export function useFileActions(
  revision: FileView,
  refreshing: boolean,
  refresh: () => Promise<void>,
) {
  const { api } = useSession();
  const [review, setReview] = useState<DraftReview | null>(null);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const active = useRef<AbortController | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);

  function reset() {
    active.current?.abort();
    setError("");
  }
  function start() {
    reset();
    active.current = new AbortController();
    return active.current.signal;
  }

  const sharing = useMutation({
    mutationFn: async ({ file, signal }: { file: FileRecord; signal: AbortSignal }) => {
      if (file.publicUrl) await api.unpublishFile(file.path, signal);
      else await api.publishFile(file, signal);
    },
    onError: (reason, { signal }) => {
      if (!signal.aborted) setError(failure("Could not update public access.", reason));
    },
    onSettled: (_, __, { signal }) => (signal.aborted ? undefined : refresh()),
  });
  const pending = submitting || sharing.isPending;
  const busy = pending || refreshing;

  function open(next: DraftReview) {
    reset();
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setReview(next);
  }
  useLayoutEffect(() => {
    if (review || busy || !opener.current) return;
    // Native focus restoration cannot target a deleted row or a temporarily
    // disabled button. Do not move focus if the user already moved elsewhere.
    if (document.activeElement === document.body) {
      opener.current.focus();
      if (document.activeElement === document.body) search.current?.focus();
    }
    opener.current = null;
  }, [review, busy]);

  async function read(file: FileRecord, edit: boolean) {
    const signal = start();
    const trigger = document.activeElement;
    try {
      const blob = await api.download(file, revision, signal);
      signal.throwIfAborted();
      if (edit) {
        const bytes = await blob.arrayBuffer();
        if (signal.aborted || document.activeElement !== trigger) return;
        let original: string;
        try {
          original = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          return setError("Only UTF-8 text files can be edited in the browser.");
        }
        if (original.includes("\u0000"))
          return setError("Binary files can be downloaded but not edited in the browser.");
        open({ kind: "edit", file, original });
      } else {
        const href = URL.createObjectURL(blob);
        try {
          const anchor = document.createElement("a");
          anchor.href = href;
          anchor.download = file.relPath.split("/").at(-1) ?? "download";
          anchor.click();
        } finally {
          URL.revokeObjectURL(href);
        }
      }
    } catch (reason) {
      if (signal.aborted) return;
      setError(failure(edit ? "Could not open file." : "Could not download file.", reason));
      await refresh();
    }
  }

  async function submit(write: (signal: AbortSignal) => Promise<void | false>) {
    if (!review || busy) return;
    const signal = start();
    setSubmitting(true);
    try {
      try {
        if ((await write(signal)) === false) return; // Replacement declined.
      } catch (reason) {
        if (signal.aborted) return;
        setError(failure(failures[review.kind], reason));
        // Only a local validation failure is safe to correct in this review.
        // A denied, conflicting or uncertain write requires fresh metadata.
        if (reason instanceof InvalidPathError) return;
      }
      if (!signal.aborted) {
        setReview(null);
        await refresh();
      }
    } finally {
      if (!signal.aborted) setSubmitting(false);
    }
  }

  return {
    search,
    review,
    pending,
    error,
    refresh() {
      reset();
      void refresh();
    },
    add: (repo: string, runtime: string) => open({ kind: "upload", repo, runtime }),
    dialog: {
      busy,
      error,
      submit,
      onClose() {
        if (busy) return;
        reset();
        setReview(null);
      },
    },
    commands: {
      busy,
      edit: (file: FileRecord) => read(file, true),
      download: (file: FileRecord) => read(file, false),
      remove: (file: FileRecord) => open({ kind: "delete", file }),
      share(file: FileRecord) {
        if (!canShareFile(file)) return;
        if (
          file.publicUrl ||
          window.confirm(
            `Anyone with the link will be able to read ${file.relPath} without signing in. Continue?`,
          )
        )
          sharing.mutate({ file, signal: start() });
      },
      async copy(file: FileRecord) {
        if (!file.publicUrl || !canShareFile(file)) return;
        const signal = start();
        try {
          await navigator.clipboard.writeText(new URL(file.publicUrl, location.origin).href);
        } catch {
          if (!signal.aborted)
            setError("Could not copy the public URL. Check clipboard permissions.");
        }
      },
    },
  };
}

export type FileCommands = ReturnType<typeof useFileActions>["commands"];
export type DraftControls = ReturnType<typeof useFileActions>["dialog"];
