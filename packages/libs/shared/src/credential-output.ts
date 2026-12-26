import { ConfigError } from "./errors.js";

// Only metadata is needed. Node CLI entry points supply the descriptor lookup.
interface OutputInfo {
  dev: number;
  ino: number;
  size: number;
  mode: number;
  nlink: number;
  uid: number;
  isFile(): boolean;
  isFIFO(): boolean;
  isSocket(): boolean;
}

/** Check before sending credentials or creating a token. A descriptor number
 * alone does not establish that the sink is private or separate from logs. */
export function requirePrivateOutput(
  binding: string | undefined,
  stat: (fd: number) => OutputInfo,
  uid?: number,
) {
  if (binding !== "3")
    throw new ConfigError("PLUTO_CONFIG_MISSING", "Private output descriptor required");
  try {
    const sink = stat(3);
    const shared = [1, 2].some((n) => {
      const other = stat(n);
      return sink.dev === other.dev && sink.ino === other.ino;
    });
    if (
      !shared &&
      sink.ino !== 0 &&
      (sink.isFIFO() ||
        sink.isSocket() ||
        (sink.isFile() &&
          sink.size === 0 &&
          sink.nlink === 1 &&
          (sink.mode & 0o077) === 0 &&
          uid !== undefined &&
          sink.uid === uid))
    )
      return;
  } catch {
    // Do not expose process details or the underlying path.
  }
  throw new ConfigError("PLUTO_CONFIG_INVALID", "Unsafe output descriptor");
}
