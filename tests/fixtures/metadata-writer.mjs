import { parentPort, workerData } from "node:worker_threads";
import { openServiceDb, commitRuntimeVersion } from "../../packages/libs/server/dist/index.js";

const db = openServiceDb(workerData.path);
parentPort.once("message", () => {
  let result;
  try {
    const { created } = commitRuntimeVersion(db, {
      org: "acme",
      repo: "portal",
      runtime: "dev",
      expectedParentHash: null,
      createdBy: null,
      files: [{ path: "file.txt", size: 1, sha256: String(workerData.index).repeat(64) }],
    });
    result = created ? "created" : "duplicate";
  } catch (error) {
    result = error.code;
  } finally {
    db.close();
  }
  parentPort.postMessage(result);
});
parentPort.postMessage("ready");
