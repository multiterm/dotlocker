import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { PlutoApi } from "../src/lib/api";
import { confirmReview, loadReleases, reviewRelease } from "../src/features/releases/review";
import { prepareUploads } from "../src/features/files/uploads";

const scope = { org: "acme", repo: "portal", runtime: "dev", managed: false };
const path = "acme/portal/dev/test.txt";
const sha256 = createHash("sha256").update("one").digest("hex");
const entry = { path: "test.txt", sha256, size: 3 };
const record = {
  ...scope,
  path,
  relPath: entry.path,
  sha256,
  size: 3,
  uploadedBy: null,
  createdAt: 1,
  updatedAt: 1,
};
const head = {
  ...scope,
  hash: "a".repeat(64),
  shortHash: "a".repeat(12),
  treeHash: sha256,
  createdAt: 1,
  createdBy: null,
  parentHash: null,
  files: [entry],
};
const api = new PlutoApi("https://fixture.invalid");
const signal = new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());
it("sends the actual reviewed parent (including empty), never silently re-bases after a conflict", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ error: "PLUTO_CONFLICT", message: "fixture-value" }, { status: 409 }),
  );
  vi.stubGlobal("fetch", fetch);
  for (const prior of [null, { ...head }]) {
    const draft = [{ ...entry, size: 8 }];
    const review = reviewRelease(scope, prior, draft);
    draft[0].size = 12;
    if (prior) prior.hash = "b".repeat(64);
    await expect(confirmReview(api, scope, review)).rejects.toThrow(/Refresh|revision changed/);
    const [url, init] = fetch.mock.calls.at(-1)!;
    expect(url).toMatch(/\/dev\/versions$/);
    expect(JSON.parse(String(init.body))).toEqual({
      files: [{ ...entry, size: 8 }],
      expectedParentHash: prior ? head.hash : null,
      source: "draft",
    });
    expect(() => confirmReview(api, { ...scope, runtime: "prod" }, review)).toThrow(/Scope/);
  }
  expect(fetch).toHaveBeenCalledTimes(2);
});
it("binds restores to a clean draft and records file removals", () => {
  const old = { ...head, files: [], hash: "b".repeat(64) };
  expect(() => reviewRelease(scope, head, [], old)).toThrow(/unpublished/);
  expect(reviewRelease(scope, head, head.files, old)).toMatchObject({
    request: {
      source: "restore",
      restoredFrom: old.hash,
      expectedParentHash: head.hash,
      files: [],
    },
    changes: { removed: [entry.path] },
  });
  expect(() => reviewRelease({ ...scope, managed: true }, head, [])).toThrow(/encrypted/);
});
it("rejects inconsistent head and history while reading the actual draft", async () => {
  const fetch = vi.fn(async (url: string) =>
    Response.json(
      url.endsWith("/head")
        ? { version: head }
        : url.endsWith("/versions")
          ? { versions: [] }
          : { files: [record] },
    ),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(loadReleases(api, scope, signal)).rejects.toThrow(/changed while loading/);
  expect(fetch.mock.calls.map((c) => c[0]).some((url) => url.endsWith("?view=draft"))).toBe(true);
});
it("discards a completed download if the organization was retired while reading it", async () => {
  const lifetime = new AbortController();
  const request = new AbortController();
  const scoped = new PlutoApi("https://fixture.invalid", undefined, lifetime.signal);
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    lifetime.abort();
    expect(init.signal?.aborted).toBe(true);
    // Simulate a buffered body that still resolves after cancellation.
    return new Response("one");
  });
  vi.stubGlobal("fetch", fetch);
  await expect(scoped.download(record, "draft", request.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(request.signal.aborted).toBe(false);
  await expect(scoped.download(record, "draft")).rejects.toMatchObject({ name: "AbortError" });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("uses immutable published URLs, rejects changed bytes and writes conditional drafts", async () => {
  const fetch = vi.fn(async (_url: string, init: RequestInit) =>
    init.method ? new Response(null, { status: 204 }) : new Response("one"),
  );
  vi.stubGlobal("fetch", fetch);
  expect(
    await (await api.download({ ...record, versionHash: head.hash }, "published")).text(),
  ).toBe("one");
  expect(fetch.mock.calls[0][0]).toMatch(new RegExp(`version=${head.hash}$`));
  await expect(api.download({ ...record, sha256: head.hash }, "draft")).rejects.toThrow(
    /revision changed/,
  );
  await api.upload(path, new TextEncoder().encode("two").buffer, sha256, false);
  await api.deleteFile(record);
  for (const [url, init] of fetch.mock.calls.slice(-2)) {
    expect(url).toMatch(/\?view=draft$/);
    expect(init.headers).toMatchObject({ "if-match": `"${sha256}"` });
  }
});
it("rejects mismatched public capabilities before they can enter a scoped file cache", async () => {
  const publicUrl = `/public/${"a".repeat(32)}`;
  const shared = { ...record, shareable: true, publicUrl };
  for (const file of [
    { ...shared, managed: true },
    { ...shared, shareable: false },
    { ...shared, versionHash: head.hash },
    { ...shared, relPath: ".env", path: "acme/portal/dev/.env" },
  ]) {
    vi.stubGlobal("fetch", async () => Response.json({ files: [file] }));
    await expect(api.files(scope.org)).rejects.toThrow(/public access/);
  }
  vi.stubGlobal("fetch", async () => Response.json({ files: [shared] }));
  expect((await api.files(scope.org)).files[0].publicUrl).toBe(publicUrl);
});
it("discards the upload queue if the scope changes during the final local read", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ managed: false }));
  const controller = new AbortController();
  const file = new File(["one"], "test.txt");
  vi.spyOn(file, "arrayBuffer").mockImplementation(async () => {
    controller.abort();
    return new TextEncoder().encode("one").buffer;
  });
  await expect(
    prepareUploads(api, scope, [file], "", [record], controller.signal),
  ).rejects.toMatchObject({ name: "AbortError" });
});
it("preflights all selections including original names before any file transport", async () => {
  const fetch = vi.fn(async () => Response.json({ managed: false }));
  vi.stubGlobal("fetch", fetch);
  await expect(
    prepareUploads(api, scope, [new File([""], ".env.keys")], "safe.txt", [], signal),
  ).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  await expect(
    prepareUploads(
      api,
      scope,
      [new File(["one"], "safe.txt"), new File(["EXAMPLE=fixture"], ".env")],
      "",
      [],
      signal,
    ),
  ).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
  await expect(
    api.upload(path, new TextEncoder().encode("SECRET=fixture").buffer, null, false),
  ).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});
