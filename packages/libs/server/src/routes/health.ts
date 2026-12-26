import type { FastifyInstance } from "fastify";
import { assertBackend, type Backend } from "../db/backend.js";
import type { ObjectStore } from "../object-store.js";

interface HealthDependencies {
  version: string;
  backend: Backend;
  store: ObjectStore;
}

export function healthRoutes(
  app: FastifyInstance,
  { version, backend, store }: HealthDependencies,
) {
  // Keep the legacy configured snapshot hint for clients. It is not proof of activation.
  app.get("/v1/health", async () => ({
    ok: true,
    version,
    releaseSnapshot: process.env.DOTLOCKER_RELEASE_SNAPSHOT ?? null,
  }));

  async function probe(): Promise<boolean> {
    try {
      await assertBackend(backend);
      if (!store.ready) return false;
      await store.ready();
      return true;
    } catch {
      return false;
    }
  }

  // Do not queue a new database request for each health check during an outage.
  let checking: Promise<boolean> | undefined;
  app.get("/v1/ready", async (_req, reply) => {
    checking ??= probe().finally(() => {
      checking = undefined;
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 5000);
      });
      const ok = await Promise.race([checking, deadline]);
      return reply.code(ok ? 200 : 503).send({ ok });
    } finally {
      clearTimeout(timer);
    }
  });
}
