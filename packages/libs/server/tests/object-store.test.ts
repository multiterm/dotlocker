import { beforeAll, describe, expect, it } from "vitest";
import { S3ObjectStore } from "../src/object-store.js";
import { exerciseObjects } from "./object-contract.js";

const endpoint = process.env.DOTLOCKER_TEST_S3_ENDPOINT;
const credentials =
  process.env.DOTLOCKER_TEST_S3_ACCESS_KEY && process.env.DOTLOCKER_TEST_S3_SECRET_KEY
    ? {
        accessKeyId: process.env.DOTLOCKER_TEST_S3_ACCESS_KEY,
        secretAccessKey: process.env.DOTLOCKER_TEST_S3_SECRET_KEY,
      }
    : undefined;

describe.skipIf(!endpoint || !credentials)("S3ObjectStore", () => {
  const bucket = process.env.DOTLOCKER_TEST_S3_BUCKET;
  const options = {
    endpoint: endpoint!,
    region: process.env.DOTLOCKER_TEST_S3_REGION ?? "garage",
    bucket: bucket!,
    ...credentials!,
  };
  let store: S3ObjectStore;
  beforeAll(() => {
    if (
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint!) ||
      !/^dotlocker-fixture-[0-9a-f]{16}$/.test(bucket ?? "")
    )
      throw new Error("Only disposable loopback buckets are permitted; run rune test-storage");
    store = new S3ObjectStore(options);
  });
  it("satisfies the filesystem object contract", async () => {
    await exerciseObjects(new S3ObjectStore({ ...options, maxBytes: 3 }));
  });
  it("round-trips paths and content-addressed blobs", async () => {
    const body = Buffer.from("garage object");
    const path = `dotlocker-test/${Date.now()}/preview/file.txt`;
    await store.write(path, body);
    expect((await store.read(path)).toString()).toBe("garage object");
    expect(await store.list(path.split("/").slice(0, -1).join("/"))).toContain(path);
    const hash = await store.writeBlob(body);
    expect(await store.readBlob(hash)).toEqual(body);
    await store.delete(path);
    expect(await store.exists(path)).toBe(false);
  });
});
