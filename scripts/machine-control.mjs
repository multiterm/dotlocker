#!/usr/bin/env node
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
export async function privateInput(path, limit = 65536) {
  if (!isAbsolute(path ?? "") || !process.getuid) throw Error("PRIVATE_FILE_REQUIRED");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const buffer = Buffer.alloc(limit + 1);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid() ||
      stat.mode & 0o077 ||
      stat.size > limit
    )
      throw Error("PRIVATE_FILE_INVALID");
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > limit) throw Error("PRIVATE_FILE_INVALID");
    return Buffer.from(buffer.subarray(0, size));
  } finally {
    buffer.fill(0);
    await file.close();
  }
}
export async function main(
  args,
  { fetcher = fetch, output = (value) => console.log(JSON.stringify(value)) } = {},
) {
  let destination,
    submitted = false,
    mutation = false,
    payload;
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        credentials: { type: "string" },
        path: { type: "string" },
        "input-file": { type: "string" },
        "secret-output": { type: "string" },
        confirm: { type: "boolean" },
        help: { type: "boolean" },
      },
    });
    if (values.help) {
      output({
        commands: ["access", "metadata", "resolve", "head", "versions", "get", "put", "delete"],
        options: [
          "--credentials PRIVATE_JSON",
          "--path org/repo/runtime/file",
          "--input-file PRIVATE_FILE",
          "--secret-output NEW_PRIVATE_FILE",
          "--confirm",
        ],
        note: "get requires private output and confirmation; put/delete require confirmation; no retries",
      });
      return 0;
    }
    const [command] = positionals;
    if (
      positionals.length !== 1 ||
      !["access", "metadata", "resolve", "head", "versions", "get", "put", "delete"].includes(
        command,
      )
    )
      throw Error();
    mutation = ["put", "delete"].includes(command);
    if ((mutation || command === "get") && values.confirm !== true) throw Error();
    if (
      (values["input-file"] && command !== "put") ||
      (values["secret-output"] && command !== "get") ||
      (values.path && command === "access")
    )
      throw Error();
    const bytes = await privateInput(values.credentials);
    let config;
    try {
      config = JSON.parse(bytes.toString("utf8"));
    } finally {
      bytes.fill(0);
    }
    if (
      !config ||
      Object.keys(config).some((key) => !["service", "url", "token"].includes(key)) ||
      config.service !== "dotlocker" ||
      typeof config.token !== "string" ||
      config.token.length !== 47 ||
      !/^tnk_[A-Za-z0-9_-]{43}$/.test(config.token)
    )
      throw Error();
    const origin = new URL(config.url);
    if (
      origin.protocol !== "https:" ||
      origin.username ||
      origin.password ||
      origin.hash ||
      origin.search ||
      origin.pathname !== "/"
    )
      throw Error();
    let path = "/v1/control/access";
    if (command !== "access") {
      const parts = (values.path ?? "").split("/");
      if (
        parts.length <
          (["metadata", "resolve"].includes(command)
            ? 2
            : ["head", "versions"].includes(command)
              ? 3
              : 4) ||
        parts.some((part) => !/^[A-Za-z0-9._-]{1,128}$/.test(part) || [".", ".."].includes(part))
      )
        throw Error();
      if (["head", "versions"].includes(command)) {
        if (parts.length !== 3) throw Error();
        path = "/v1/runtimes/" + parts.map(encodeURIComponent).join("/") + "/" + command;
      } else
        path =
          (command === "metadata"
            ? "/v1/files-meta/"
            : command === "resolve"
              ? "/v1/resolve/"
              : "/v1/files/") + parts.map(encodeURIComponent).join("/");
    }
    if (command === "put") payload = await privateInput(values["input-file"], 262144);
    if (command === "get") {
      if (!isAbsolute(values["secret-output"] ?? "")) throw Error();
      destination = await open(
        values["secret-output"],
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
    }
    const signal = AbortSignal.timeout(15000);
    submitted = true;
    const response = await fetcher(origin.origin + path, {
      method: command === "put" ? "PUT" : command === "delete" ? "DELETE" : "GET",
      redirect: "error",
      cache: "no-store",
      signal,
      headers: {
        authorization: `Bearer ${config.token}`,
        ...(mutation ? { "x-dotlocker-confirm": "change" } : {}),
        ...(payload ? { "content-type": "application/octet-stream" } : {}),
      },
      ...(payload ? { body: payload } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status < 500 && response.status !== 408) submitted = false;
      throw Error();
    }
    if (response.status === 204) {
      if (!mutation) throw Error();
      output({ ok: true });
      return 0;
    }
    const reader = response.body?.getReader();
    if (!reader) throw Error();
    const cancel = () => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        signal.throwIfAborted();
        const part = await reader.read();
        signal.throwIfAborted();
        if (part.done) break;
        size += part.value.length;
        if (size > 1048576) throw Error();
        chunks.push(part.value);
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const body = Buffer.concat(chunks);
    try {
      if (destination) {
        await destination.writeFile(body);
        await destination.sync();
        output({ secretSaved: true, bytes: body.length });
      } else {
        const value = JSON.parse(body.toString("utf8"));
        if (JSON.stringify(value).includes(config.token)) throw Error();
        output(value);
      }
    } finally {
      body.fill(0);
    }
    return 0;
  } catch {
    output({ error: "DOTLOCKER_CONTROL_FAILED", resultUnconfirmed: mutation && submitted });
    return 1;
  } finally {
    payload?.fill(0);
    await destination?.close();
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  process.exitCode = await main(process.argv.slice(2));
