import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { InvalidPathError, NotFoundError, PayloadTooLargeError } from "@dotlocker/shared";
import type { ObjectStore } from "../src/object-store.js";
import type { BlobInventory } from "../src/retention.js";

// Run with the same byte limit on each adapter, always in a disposable store.
export async function exerciseObjects(store: ObjectStore & BlobInventory) {
  const org = `fixture-${randomUUID()}`;
  const prefix = `${org}/app/dev`;
  const name = `${prefix}/a.txt`;
  const other = `${org}/app/preview/a.txt`;
  const body = Buffer.from([0, 255, 10]);
  await store.ready!();
  expect(await store.exists(name)).toBe(false);
  await expect(store.read(name)).rejects.toThrow(NotFoundError);
  await store.write(name, body);
  await store.write(other, Buffer.from("two"));
  expect(await store.read(name)).toEqual(body);
  expect(await store.list(prefix)).toEqual([name]);
  expect(await store.listOrg(org)).toEqual([name, other]);
  const hash = await store.writeBlob(body);
  expect(await store.writeBlob(body)).toBe(hash);
  await store.write(name, Buffer.from("new"));
  expect(await store.read(name)).toEqual(Buffer.from("new"));
  await store.delete(name);
  expect(await store.list(prefix)).toEqual([]);
  expect(await store.readBlob(hash)).toEqual(body);
  const blobs = [];
  for await (const blob of store.inventory()) if (blob.sha256 === hash) blobs.push(blob);
  expect(blobs).toEqual([{ sha256: hash, bytes: body.length, modifiedAt: expect.any(Number) }]);
  expect(await store.read(other)).toEqual(Buffer.from("two"));
  await store.delete(other);
  await expect(store.delete(name)).rejects.toThrow(NotFoundError);
  for (const invalid of [`/${name}`, `${prefix}/../x`, `${prefix}\\bad`, `${prefix}//file`]) {
    await expect(store.write(invalid, body)).rejects.toThrow(InvalidPathError);
  }
  await expect(store.write(name, Buffer.alloc(4))).rejects.toThrow(PayloadTooLargeError);
  await expect(store.writeBlob(Buffer.alloc(4))).rejects.toThrow(PayloadTooLargeError);
}
