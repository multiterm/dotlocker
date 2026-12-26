import { canShareFile, type FileRecord, type FileView } from "~webui/lib/api";
import type { FileCommands } from "./useFileActions";

interface Props {
  file: FileRecord;
  revision: FileView;
  commands: FileCommands;
}

export function FileActions({ file, revision, commands }: Props) {
  const draft = revision === "draft";
  const { busy, edit, download, share, remove } = commands;
  return (
    <div
      className="flex flex-wrap justify-end gap-1"
      role="group"
      aria-label={`Actions for ${file.path}`}
    >
      {draft && (
        <button className="secondary inline" disabled={busy} onClick={() => void edit(file)}>
          Edit draft
        </button>
      )}
      <button className="secondary inline" disabled={busy} onClick={() => void download(file)}>
        Download
      </button>
      {draft && canShareFile(file) && (
        <button className="secondary inline" disabled={busy} onClick={() => share(file)}>
          {file.publicUrl ? "Make private" : "Share publicly"}
        </button>
      )}
      {draft && (
        <button className="secondary inline" disabled={busy} onClick={() => remove(file)}>
          Delete draft
        </button>
      )}
    </div>
  );
}

export function PublicLink({ file, commands, grid }: Omit<Props, "revision"> & { grid?: boolean }) {
  if (!file.publicUrl || !canShareFile(file))
    return grid ? null : <span className="pill">Private</span>;
  return (
    <button
      className="secondary inline"
      disabled={commands.busy}
      onClick={() => void commands.copy(file)}
    >
      {grid ? "Copy URL" : "Public · copy URL"}
    </button>
  );
}
