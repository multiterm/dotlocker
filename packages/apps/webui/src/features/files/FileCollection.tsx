import { Skeleton, Table } from "@dotlocker/ui";
import type { CollectionView } from "~webui/components/ViewToggle";
import type { FileRecord, FileView } from "~webui/lib/api";
import { FileActions, PublicLink } from "./FileActions";
import type { FileCommands } from "./useFileActions";

interface Props {
  files: FileRecord[];
  revision: FileView;
  view: CollectionView;
  loading: boolean;
  commands: FileCommands;
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 ** 2).toFixed(1)} MB`;
}

const empty = "No files match your search and filters.";

export function FileCollection({ files, revision, view, loading, commands }: Props) {
  if (view === "grid")
    return (
      <div className="grid gap-4 p-5 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
        {loading ? (
          Array.from({ length: 8 }, (_, index) => (
            <Skeleton key={index} className="h-48 rounded-[var(--pl-radius-sm)]" />
          ))
        ) : files.length ? (
          files.map((file) => (
            <article
              key={file.path}
              className="pl-card-enter flex min-h-48 flex-col rounded-[var(--pl-radius-sm)] border border-[var(--pl-line)] bg-[var(--pl-elevated)] p-4 shadow-sm"
            >
              <div className="flex items-start justify-between gap-3">
                <span
                  aria-hidden
                  className="grid h-10 w-10 place-items-center rounded border border-[var(--pl-line)] bg-[var(--pl-surface)]"
                >
                  ▤
                </span>
                <span className="pill">{file.runtime}</span>
              </div>
              <code className="mt-4 line-clamp-2 font-semibold">{file.relPath}</code>
              <p className="mt-1 text-xs text-[var(--pl-muted)]">
                {file.repo} · {formatBytes(file.size)}
              </p>
              <p className="mt-1 text-[10px] text-[var(--pl-subtle)]">
                Updated {new Date(file.updatedAt).toLocaleString()}
              </p>
              <div className="mt-auto flex flex-wrap gap-1 pt-4">
                {file.versionHash && <code>Version {file.versionHash.slice(0, 12)}</code>}
                <FileActions file={file} revision={revision} commands={commands} />
                <PublicLink file={file} commands={commands} grid />
              </div>
            </article>
          ))
        ) : (
          <p className="col-span-full py-12 text-center text-[var(--pl-muted)]">{empty}</p>
        )}
      </div>
    );

  return (
    <div
      role="region"
      aria-label="File table"
      tabIndex={0}
      className="overflow-x-auto focus-visible:-outline-offset-2"
    >
      <Table
        caption={revision === "draft" ? "Draft files" : "Published files"}
        className="mt-0 min-w-[980px] rounded-none border-0"
      >
        <thead>
          <tr>
            <th>Name</th>
            <th>Repository</th>
            <th>Runtime</th>
            <th>Size</th>
            <th>Modified</th>
            <th>Access</th>
            <th className="w-20 text-right">Actions</th>
          </tr>
        </thead>
        <tbody>
          {loading ? (
            Array.from({ length: 5 }, (_, index) => (
              <tr key={index}>
                <td>
                  <div className="flex items-center gap-3">
                    <Skeleton className="h-8 w-8 shrink-0" />
                    <div className="grid gap-2">
                      <Skeleton className="h-3.5 w-48" />
                      <Skeleton className="h-2.5 w-24" />
                    </div>
                  </div>
                </td>
                <td>
                  <Skeleton className="h-3.5 w-24" />
                </td>
                <td>
                  <Skeleton className="h-6 w-20 rounded-full" />
                </td>
                <td>
                  <Skeleton className="h-3.5 w-14" />
                </td>
                <td>
                  <Skeleton className="h-3.5 w-32" />
                </td>
                <td>
                  <Skeleton className="h-6 w-20 rounded-full" />
                </td>
                <td>
                  <Skeleton className="ml-auto h-8 w-16" />
                </td>
              </tr>
            ))
          ) : files.length ? (
            files.map((file) => (
              <tr key={file.path}>
                <td>
                  <div className="flex items-center gap-3">
                    <span
                      className="grid h-8 w-8 shrink-0 place-items-center rounded-[var(--pl-radius-xs)] border border-[var(--pl-line)] bg-[var(--pl-surface)] text-[var(--pl-muted)]"
                      aria-hidden
                    >
                      ▤
                    </span>
                    <div className="min-w-0">
                      <code className="block max-w-[340px] truncate font-semibold">
                        {file.relPath}
                      </code>
                      <span className="text-[10px] text-[var(--pl-subtle)]">
                        {file.sha256.slice(0, 12)}…{" "}
                        {file.versionHash && `· version ${file.versionHash.slice(0, 12)}`}
                      </span>
                    </div>
                  </div>
                </td>
                <td>
                  <b className="text-[var(--pl-text)]">{file.repo}</b>
                </td>
                <td>
                  <span className="pill">{file.runtime}</span>
                </td>
                <td>{formatBytes(file.size)}</td>
                <td>{new Date(file.updatedAt).toLocaleString()}</td>
                <td>
                  <PublicLink file={file} commands={commands} />
                </td>
                <td className="text-right">
                  <FileActions file={file} revision={revision} commands={commands} />
                </td>
              </tr>
            ))
          ) : (
            <tr>
              <td colSpan={7} className="py-12 text-center text-[var(--pl-muted)]">
                {empty}
              </td>
            </tr>
          )}
        </tbody>
      </Table>
    </div>
  );
}
