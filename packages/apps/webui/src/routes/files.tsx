import { createRoute } from "@tanstack/react-router";
import { useState } from "react";
import { FileWorkspace } from "~webui/features/files/FileWorkspace";
import type { FileView } from "~webui/lib/api";
import { errorMessage } from "~webui/lib/errors";
import { useFileList, useRefreshRuntimes } from "~webui/lib/runtime-queries";
import { AppRoute } from "./app";

export const FilesRoute = createRoute({
  getParentRoute: () => AppRoute,
  path: "/files",
  component: FilesPage,
});

function FilesPage() {
  const [selected, setRevision] = useState<FileView>();
  const revision = selected ?? "draft";
  const list = useFileList(revision);
  const refresh = useRefreshRuntimes();
  // A refetch error can coexist with cached data. Unmount the entire editor,
  // including its local bytes, selectors and pending downloads, on denial.
  if (list.isError)
    return (
      <section className="card">
        <p role="alert">Could not load files. {errorMessage(list.error)}</p>
        <button disabled={list.isFetching} onClick={() => void refresh()}>
          Refresh
        </button>
      </section>
    );
  return (
    <FileWorkspace
      key={revision}
      revision={revision}
      focusRevision={selected !== undefined}
      onRevision={setRevision}
      files={list.data?.files ?? []}
      loading={list.isPending}
      refreshing={list.isFetching}
      refresh={refresh}
    />
  );
}
