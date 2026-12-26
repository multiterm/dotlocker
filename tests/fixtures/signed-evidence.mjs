import { generateKeyPairSync, sign } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";

// External fixture only: neither private key is exported, persisted, sent to
// Dotlocker or supplied to the consumer. Each source signs its own message.
export function fixtureObservers(scope, file) {
  const keys = {
    prepared: generateKeyPairSync("ed25519"),
    running: generateKeyPairSync("ed25519"),
  };
  const config = JSON.stringify([
    {
      ...scope,
      file,
      preparationKey: keys.prepared.publicKey.export({ format: "jwk" }).x,
      runningKey: keys.running.publicKey.export({ format: "jwk" }).x,
    },
  ]);
  function signed(role, record, source = role) {
    const payload = Buffer.from(JSON.stringify(record)).toString("base64url");
    const message = Buffer.from(`dotlocker-release-v1:${role}:${payload}`);
    const signature = sign(null, message, keys[source].privateKey).toString("base64url");
    return { payload, signature };
  }
  function replace(pair) {
    writeFileSync(file + ".tmp", JSON.stringify(pair), { flag: "wx", mode: 0o600 });
    renameSync(file + ".tmp", file);
  }
  return { config, signed, replace };
}
