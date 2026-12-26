import { expect, it } from "vitest";
import { integrationSetup, readOnlyDeployment } from "../src/deployment.js";

const scope = { org: "acme", repo: "app", runtime: "preview" };
const hash = "a".repeat(64);

it("plans the same pinned read for each preparation environment and keeps MCP metadata-only", () => {
  const input = { ...scope, token: "private-token-fixture", server: "private-server-fixture" };
  for (const name of [
    "sandblocks",
    "envx",
    "rune",
    "github-actions",
    "docker",
    "kubernetes",
  ] as const) {
    const plan = integrationSetup(input, name, hash);
    expect(plan.requiredGrants).toEqual(["dotlocker:metadata:read", "dotlocker:secrets:read"]);
    expect(plan.prepare).toEqual(readOnlyDeployment(scope, hash).prepare);
    expect(plan.check).toBe("dotlocker doctor --runtime=preview --json");
    expect(plan.instructions).toHaveLength(2);
    expect(plan.managedLayout).toBe("unknown");
    expect(integrationSetup(input, name, hash, [{ path: ".env" }]).managedLayout).toBe(
      "single-env",
    );
    expect(
      integrationSetup(input, name, hash, [{ path: ".env" }, { path: "other" }]).managedLayout,
    ).toBe("incompatible");
    expect(JSON.stringify(plan)).not.toMatch(/private-(token|server)-fixture/);
    expect(() => integrationSetup(input, name, null)).toThrow();
  }
  const tool = integrationSetup(input, "mcp", null);
  expect(tool.requiredGrants).toEqual(["dotlocker:metadata:read"]);
  expect(tool.prepare).toBeNull();
  expect(tool.preview).toEqual({ mcpServers: { dotlocker: { command: "dotlocker-mcp" } } });
  expect(JSON.stringify(tool)).not.toMatch(
    /private-(token|server)-fixture|secrets:read|dotlocker pull|DOTLOCKER_TOKEN/,
  );
  expect(() => integrationSetup({ ...scope, runtime: "--help" }, "mcp", null)).toThrow();
});

it("plans a pinned pull, not a key or a grant, without copying configuration", () => {
  const input = { ...scope, token: "private", server: "private", required: ["PRIVATE"] };
  expect(readOnlyDeployment(input, hash)).toEqual({
    namespace: "acme/app/preview",
    version: hash,
    requiredGrants: ["dotlocker:metadata:read", "dotlocker:secrets:read"],
    resource: { path: "acme/app/preview/**", access: "read" },
    prepare: `dotlocker pull --org=acme --repo=app --runtime=preview --version=${hash}`,
  });
});

it("does not construct commands from arbitrary paths, legacy selectors or short references", () => {
  for (const runtime of ["_", "../prod", "dev prod", "Dev", "--help", "*", "a".repeat(64)])
    expect(() => readOnlyDeployment({ ...scope, runtime }, hash)).toThrow();
  for (const ref of ["", hash.slice(0, 12), `--version=${hash}`, `${hash};other`])
    expect(() => readOnlyDeployment(scope, ref)).toThrow();
});
