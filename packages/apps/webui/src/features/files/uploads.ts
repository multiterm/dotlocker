import {
  assertSafeName,
  canonicalFiles,
  InvalidPathError,
  runtimePrefix,
  validatePayload,
  type RuntimeScope,
} from "@dotlocker/shared";
import type { FileRecord, PlutoApi } from "../../lib/api";

// Check the entire selection locally before sending any file. Metadata lookups
// contain only the target namespace, never a file, path override or key.
export async function prepareUploads(
  api: PlutoApi,
  scope: RuntimeScope,
  selection: File[],
  override: string,
  current: FileRecord[],
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const prefix = runtimePrefix(scope);
  const paths = selection.map((file) => {
    assertSafeName(file.name);
    const path = selection.length === 1 && override.trim() ? override.trim() : file.name;
    assertSafeName(path);
    return path;
  });
  canonicalFiles(
    scope,
    selection.map((file, i) => ({ path: paths[i], size: file.size, sha256: "0".repeat(64) })),
  );
  const { managed } = await api.writePolicy(scope, signal);
  signal.throwIfAborted();
  if (!selection.length || (managed && (paths.length !== 1 || paths[0] !== ".env")))
    throw new InvalidPathError("Select exactly one encrypted .env for a managed runtime.", "");
  const queue = [];
  for (const [index, file] of selection.entries()) {
    const path = `${prefix}/${paths[index]}`;
    const body = await file.arrayBuffer();
    // File reads do not consume AbortSignal. Never offer a stale overwrite prompt.
    signal.throwIfAborted();
    validatePayload(file.name, new Uint8Array(body));
    validatePayload(paths[index], new Uint8Array(body), managed);
    const expected = current.find((f) => f.path === path)?.sha256 ?? null;
    queue.push({ path, body, expected, managed });
  }
  return queue;
}
