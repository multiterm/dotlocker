import type { PeerCertificate } from "node:tls";
import { expect, it } from "vitest";
import { developmentPostgresTls } from "../src/db/postgres.js";

function certificate(subjectaltname: string) {
  return { subjectaltname } as PeerCertificate;
}

it("verifies the bound IPv4 address even when the upgraded socket reports localhost", () => {
  const tls = developmentPostgresTls(
    "postgresql://192.0.2.7:5432/dotlocker_dev?sslmode=verify-full",
  );
  expect(tls.rejectUnauthorized).toBe(true);
  const verify = tls.checkServerIdentity!;
  expect(verify("localhost", certificate("IP Address:192.0.2.7"))).toBeUndefined();
  for (const san of ["IP Address:192.0.2.8", "DNS:localhost", "DNS:192.0.2.7"])
    expect(verify("localhost", certificate(san))).toMatchObject({
      code: "ERR_TLS_CERT_ALTNAME_INVALID",
    });
});

it("keeps DNS verification and rejects ambiguous or downgraded transport", () => {
  const url = "postgres://db.invalid/dotlocker_dev?sslmode=verify-full";
  const verify = developmentPostgresTls(url).checkServerIdentity!;
  expect(verify("db.invalid", certificate("DNS:db.invalid"))).toBeUndefined();
  expect(verify("other.invalid", certificate("DNS:other.invalid"))).toBeInstanceOf(Error);
  for (const input of [
    url.replace("db.invalid", "db.invalid,other.invalid"),
    url.replace("verify-full", "require"),
    url + "&sslmode=disable",
  ])
    expect(() => developmentPostgresTls(input)).toThrow(/single verified/);
});
