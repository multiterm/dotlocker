import { Link } from "@tanstack/react-router";
import { useLayoutEffect, useMemo, useState } from "react";
import { ViewToggle, useStoredView } from "~webui/components/ViewToggle";
import type { FileRecord, FileView } from "~webui/lib/api";
import { useSession } from "~webui/lib/session";
import { DraftDialog } from "./DraftDialog";
import { FileCollection } from "./FileCollection";
import { UploadDialog } from "./UploadDialog";
import { useFileActions } from "./useFileActions";

interface FileWorkspaceProps {
  revision: FileView;
  focusRevision: boolean;
  onRevision(view: FileView): void;
  files: FileRecord[];
  loading: boolean;
  refreshing: boolean;
  refresh(): Promise<void>;
}

export function FileWorkspace({
  revision,
  focusRevision,
  onRevision,
  files,
  loading,
  refreshing,
  refresh,
}: FileWorkspaceProps) {
  const { org } = useSession();
  const [repoFilter, setRepoFilter] = useState("");
  const [runtimeFilter, setRuntimeFilter] = useState("");
  const [query, setQuery] = useState("");
  const [view, setView] = useStoredView("dotlocker.files.view");
  const actions = useFileActions(revision, refreshing, refresh);
  const { commands, review } = actions;
  const repos = useMemo(() => [...new Set(files.map((file) => file.repo))].sort(), [files]);
  const runtimes = useMemo(
    () =>
      [
        ...new Set(
          files
            .filter((file) => !repoFilter || file.repo === repoFilter)
            .map((file) => file.runtime),
        ),
      ].sort(),
    [files, repoFilter],
  );
  // A successful refresh can also remove a scope. Do not keep a hidden
  // selection when the native select falls back to its first option.
  useLayoutEffect(() => {
    if (repoFilter && !repos.includes(repoFilter)) {
      setRepoFilter("");
      setRuntimeFilter("");
    } else if (runtimeFilter && !runtimes.includes(runtimeFilter)) setRuntimeFilter("");
  }, [repos, runtimes, repoFilter, runtimeFilter]);
  const visibleFiles = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return files.filter(
      (file) =>
        (!repoFilter || file.repo === repoFilter) &&
        (!runtimeFilter || file.runtime === runtimeFilter) &&
        (!normalizedQuery ||
          `${file.repo}/${file.runtime}/${file.relPath}`.toLowerCase().includes(normalizedQuery)),
    );
  }, [files, query, repoFilter, runtimeFilter]);

  return (
    <>
      <section className="card p-0">
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--pl-line)] px-5 py-4">
          <div>
            <h3 className="mb-0">{revision === "draft" ? "Draft files" : "Published files"}</h3>
            <p className="text-xs">
              {revision === "draft"
                ? "Edits do not change a published snapshot."
                : "Read-only files pinned to their listed version."}{" "}
              <Link to="/releases">Review releases</Link>
            </p>
            <p role="status" className="mb-0 mt-1 text-xs text-[var(--pl-muted)]">
              {loading
                ? "Loading files…"
                : `${visibleFiles.length} of ${files.length} files in ${org}`}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="File revision"
              autoFocus={focusRevision}
              value={revision}
              disabled={actions.pending}
              onChange={(event) => onRevision(event.target.value as FileView)}
            >
              <option value="draft">Draft</option>
              <option value="published">Published</option>
            </select>
            <button className="secondary" disabled={commands.busy} onClick={actions.refresh}>
              Refresh
            </button>
            <ViewToggle value={view} onChange={setView} />
            {revision === "draft" && (
              <button
                disabled={loading || commands.busy}
                onClick={() => actions.add(repoFilter, repoFilter ? runtimeFilter : "")}
                aria-label="Add file"
              >
                <span className="text-lg leading-none" aria-hidden>
                  +
                </span>{" "}
                Add file
              </button>
            )}
          </div>
        </header>
        <div className="grid grid-cols-1 gap-3 border-b border-[var(--pl-line)] bg-[var(--pl-surface)] px-5 py-4 md:grid-cols-[minmax(240px,1fr)_200px_200px]">
          <label className="relative mt-0 block">
            <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-[var(--pl-subtle)]">
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                aria-hidden
              >
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
            </span>
            <input
              ref={actions.search}
              className="pl-9"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search files by path…"
              aria-label="Search files"
            />
          </label>
          <label className="mt-0 block">
            <span className="sr-only">Repository</span>
            <select
              value={repoFilter}
              onChange={(event) => {
                setRepoFilter(event.target.value);
                setRuntimeFilter("");
              }}
              aria-label="Filter by repository"
            >
              <option value="">All repositories</option>
              {repos.map((repo) => (
                <option key={repo} value={repo}>
                  {repo}
                </option>
              ))}
            </select>
          </label>
          <label className="mt-0 block">
            <span className="sr-only">Runtime</span>
            <select
              value={runtimeFilter}
              onChange={(event) => setRuntimeFilter(event.target.value)}
              aria-label="Filter by runtime"
            >
              <option value="">All runtimes</option>
              {runtimes.map((runtime) => (
                <option key={runtime} value={runtime}>
                  {runtime}
                </option>
              ))}
            </select>
          </label>
        </div>
        {actions.error && !review && (
          <p role="alert" className="err mx-5 mt-4 text-xs">
            {actions.error}
          </p>
        )}
        <FileCollection
          files={visibleFiles}
          view={view}
          loading={loading}
          revision={revision}
          commands={commands}
        />
      </section>
      {review &&
        (review.kind === "upload" ? (
          <UploadDialog review={review} files={files} {...actions.dialog} />
        ) : (
          <DraftDialog review={review} {...actions.dialog} />
        ))}
    </>
  );
}
