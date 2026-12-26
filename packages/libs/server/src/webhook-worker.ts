import { createHmac } from "node:crypto";
import https from "node:https";
import { BlockList, isIPv4 } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { ConfigError, isValidOrgName } from "@dotlocker/shared";
import type { Backend } from "./db/backend.js";
import { destinationHash, webhookUrl } from "./webhooks.js";
import {
  claimDelivery,
  finishDelivery,
  type DeliveryClaim,
  type Outcome,
} from "./webhook-outbox.js";

interface SignedPost {
  method: "POST";
  body: string;
  headers: Record<string, string>;
  signal: AbortSignal;
}
type Transport = (org: string, url: string, request: SignedPost) => Promise<number>;
class Blocked extends Error {}

const reserved = new BlockList();
for (const subnet of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
]) {
  const [address, bits] = subnet.split("/");
  reserved.addSubnet(address, Number(bits));
}

// Only an operator can authorize egress. Match the organization and entire
// canonical URL, connect to the approved public IP without DNS, and authenticate
// the original hostname with TLS. Never follow redirects or consume a body.
export function webhookTransport(configuration: string | undefined): Transport {
  const pins = new Map<string, string>();
  try {
    const items = JSON.parse(configuration ?? "null");
    if (!Array.isArray(items) || !items.length) throw new Error();
    for (const { org, url, address } of items) {
      const key = `${org}:${webhookUrl(url).href}`;
      if (
        typeof org !== "string" ||
        !isValidOrgName(org) ||
        !isIPv4(address) ||
        reserved.check(address) ||
        pins.has(key)
      )
        throw new Error();
      pins.set(key, address);
    }
  } catch {
    throw new ConfigError("PLUTO_CONFIG_INVALID", "Invalid webhook destination policy");
  }
  return async (org, url, { method, headers, body, signal }) => {
    const address = pins.get(`${org}:${url}`);
    if (!address) throw new Blocked();
    const target = webhookUrl(url);
    return new Promise<number>((resolve, reject) => {
      const req = https.request(
        {
          hostname: address,
          servername: target.hostname,
          port: 443,
          path: target.pathname,
          agent: false,
          rejectUnauthorized: true,
          method,
          signal,
          headers: { ...headers, host: target.hostname, "content-length": Buffer.byteLength(body) },
        },
        (response) => {
          response.destroy();
          resolve(response.statusCode ?? 500);
        },
      );
      req.once("error", reject);
      req.end(body);
    });
  };
}

const maxAttempts = 5;
async function send(claim: DeliveryClaim, post: Transport, clock: () => number): Promise<Outcome> {
  const { id, event, url, payload, org, attempts } = claim;
  if (attempts > maxAttempts)
    return { status: "failed", error: "attempt limit", response: null, available: 0 };
  let response: number | null = null;
  let error: string;
  try {
    if (destinationHash(url) !== claim.destination_hash) throw new Blocked();
    const timestamp = Math.floor(clock() / 1000).toString();
    const signature = createHmac("sha256", claim.signing_secret)
      .update(`${timestamp}.${payload}`)
      .digest("hex");
    response = await post(org, url, {
      method: "POST",
      body: payload,
      signal: AbortSignal.timeout(10_000),
      headers: {
        "content-type": "application/json",
        "user-agent": "Pluto-Webhooks/1.0",
        "x-pluto-delivery": id,
        "x-pluto-event": `pluto.${event}`,
        "x-pluto-timestamp": timestamp,
        "x-pluto-signature": `sha256=${signature}`,
      },
    });
    if (response >= 200 && response < 300)
      return { status: "delivered", error: null, response, available: 0 };
    error = `HTTP ${response}`;
  } catch (reason) {
    if (reason instanceof Blocked)
      return { status: "failed", error: "destination blocked", response: null, available: 0 };
    error = "delivery failed";
  }
  const retry =
    attempts < maxAttempts &&
    (response === null || response === 408 || response === 429 || response >= 500);
  return {
    status: retry ? "pending" : "failed",
    error,
    response,
    available: retry ? clock() + 1000 * 2 ** (attempts - 1) : 0,
  };
}

export async function webhookBatch(
  backend: Backend,
  post: Transport,
  clock = Date.now,
): Promise<number> {
  async function attempt() {
    const claim = await claimDelivery(backend, clock());
    if (!claim) return 0;
    const outcome = await send(claim, post, clock);
    await finishDelivery(backend, claim, outcome, clock());
    return 1;
  }
  // Drain all in-flight attempts even if one database call fails, before the
  // owner closes its connection. Never retain arbitrary transport errors.
  const results = await Promise.allSettled(Array.from({ length: 4 }, attempt));
  let count = 0;
  for (const result of results) {
    if (result.status === "rejected") throw new Error("webhook persistence unavailable");
    count += result.value;
  }
  return count;
}

export async function runWebhookWorker(backend: Backend, post: Transport, signal: AbortSignal) {
  while (!signal.aborted) {
    const processed = await webhookBatch(backend, post);
    if (!processed && !signal.aborted) {
      try {
        await sleep(500, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  }
}
