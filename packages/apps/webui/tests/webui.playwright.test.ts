import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import axe from "axe-core";
import {
  application,
  humanHeaders,
  mockAuthority,
  proof,
  subject,
} from "../../../libs/server/tests/authority-fixture.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import {
  buildServer,
  createOrg,
  createUser,
  grantOrgAdmin,
  grantRuntime,
  revokeGrant,
  recentAudit,
  FileStore,
  openDb,
  listRuntimeVersions,
  webhookBatch,
  type DB,
} from "../../../libs/cli/dist/server/index.js";

const email = "admin@example.invalid";
const prefix = "acme/portal/dev";
const path = `/v1/files/${prefix}/notes.txt?view=draft`;
const site = resolve(import.meta.dirname, "../../site/dist");

describe("built dot.locker dashboard and site", () => {
  let root: string,
    db: DB,
    app: Awaited<ReturnType<typeof buildServer>>,
    browser: Browser,
    page: Page,
    base: string;
  let pageErrors: number, externalRequests: number;
  let observation: unknown;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const heading = (name: string) => page.getByRole("heading", { name, exact: true });
  const history = () => listRuntimeVersions(db, "acme", "portal", "dev");
  async function expectFocus(target: Locator) {
    await expect
      .poll(() => target.evaluate((el) => document.activeElement === el), { timeout: 3000 })
      .toBe(true);
  }
  async function signIn() {
    await page.goto(base + "/login");
    await button("Continue with Keyname").click();
    await page.waitForURL(base + "/");
    await heading("Overview").waitFor();
    await page.getByText(email, { exact: true }).first().waitFor();
  }
  function standaloneSession(org = "acme") {
    return {
      token: {
        id: "session-id01",
        org,
        userEmail: email,
        service: null,
        expiresAt: null,
        scopes: [{ path: `${org}/_session`, access: "read" }],
      },
      identityEmail: email,
      orgs: org === "acme" ? [org] : ["acme", org],
      grants: [],
    };
  }
  async function standaloneScreen() {
    // Intercept standalone UI operations. The scoped server never enables local provisioning.
    await signIn();
    await page.route(base + "/v1/me", (route) => route.fulfill({ json: standaloneSession() }));
  }
  const organization = (name: string) =>
    page.locator('button[aria-haspopup="listbox"]').filter({ hasText: name });
  const orgList = () => page.getByRole("listbox", { name: "Organization" });
  async function chooseOther() {
    await organization("acme").click();
    await orgList().getByRole("option", { name: /other/ }).click();
  }
  async function put(body: string) {
    const response = await page.request.put(base + path, {
      headers: { ...humanHeaders, "content-type": "application/octet-stream" },
      data: Buffer.from(body),
    });
    expect(response.status()).toBe(204);
  }
  async function releases() {
    await page.goto(base + "/releases");
    await page.getByLabel("Repository", { exact: true }).selectOption("portal");
    await page.getByLabel("Runtime", { exact: true }).selectOption("dev");
    await heading("Release history").waitFor();
  }
  async function publish() {
    await button("Review draft").click();
    const response = page.waitForResponse(
      (r) => r.url().endsWith("/versions") && r.request().method() === "POST",
    );
    await button("Publish reviewed draft").click();
    expect((await response).status()).toBe(201);
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await page.getByText(history()[0].shortHash, { exact: true }).first().waitFor();
  }
  async function accessibility() {
    await page.addScriptTag({ content: axe.source });
    const violations = await page.evaluate(async () => {
      const { violations } = await window.axe.run(document, {
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      });
      return violations.map((v) => ({ id: v.id, nodes: v.nodes.slice(0, 5).map((n) => n.target) }));
    });
    expect(violations).toEqual([]);
  }
  beforeEach(async () => {
    pageErrors = externalRequests = 0;
    for (const name of [
      "DOTLOCKER_DATABASE_URL",
      "PLUTO_DATABASE_URL",
      "DATABASE_URL",
      "DOTLOCKER_S3_ENDPOINT",
      "TENANCY_API_URL",
      "KEYNAME_ISSUER_URL",
    ])
      if (process.env[name]) throw new Error("Use the isolated browser test environment");
    root = mkdtempSync(join(tmpdir(), "dotlocker-ui-"));
    db = openDb(":memory:");
    createUser(db, { email, password: randomUUID(), verified: true });
    for (const org of ["acme", "other"]) {
      createOrg(db, org);
      grantOrgAdmin(db, email, org);
    }
    db.prepare("UPDATE users SET keyname_subject = ? WHERE email = ?").run(subject, email);
    const { authority } = mockAuthority();
    authority.token.userEmail = email;
    authority.organizations.push({ id: "org-two", role: "admin", status: "active" });
    vi.stubEnv("DOTLOCKER_TENANCY_ORGANIZATIONS", '{"acme":"org-one","other":"org-two"}');
    vi.stubEnv("DOTLOCKER_TENANCY_PROJECTS", '{"acme/portal":"project-one"}');
    observation = undefined;
    app = await buildServer({
      db,
      store: new FileStore({ root }),
      releaseEvidence: async () => observation,
    });
    base = await app.listen({ host: "127.0.0.1", port: 0 });
    const html = await app.inject({ url: "/login" });
    expect(html.body).toEqual(
      readFileSync(resolve(import.meta.dirname, "../dist/index.html"), "utf8"),
    );
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage({ reducedMotion: "reduce", serviceWorkers: "block" });
    page.setDefaultTimeout(5500);
    page.on("pageerror", () => pageErrors++);
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === base) {
        const headers = route.request().headers();
        if (
          headers["x-tenancy-application-token"] ||
          headers["x-tenancy-service"] ||
          url.href.includes(proof)
        ) {
          externalRequests++;
          return route.abort();
        }
        return route.continue();
      }
      if (url.href === "https://api.keyname.dev/auth.js")
        return route.fulfill({
          contentType: "text/javascript",
          body: `window.Keyname={ready:Promise.resolve(null),signIn:async()=>({}),getAccessToken:async()=>${JSON.stringify(proof)},signOut:async()=>{},onAuthChange(listener){window.authChange=listener;return ()=>{delete window.authChange}}}`,
        });
      if (
        url.origin === "https://site.invalid" &&
        /^\/(?:assets\/[a-zA-Z0-9_-]+\.(?:js|css)|dotlocker-tile\.svg)?$/.test(url.pathname)
      )
        return route.fulfill({
          path: join(site, url.pathname === "/" ? "index.html" : url.pathname),
        });
      externalRequests++;
      return route.abort();
    });
  }, 30000);
  afterEach(async () => {
    await browser?.close();
    await app?.close();
    if (db?.open) db.close();
    if (root) rmSync(root, { recursive: true, force: true });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    expect({ pageErrors, externalRequests }).toEqual({ pageErrors: 0, externalRequests: 0 });
  });
  it("requires a session, signs in, reloads deep links and clears organization state", async () => {
    expect((await page.request.get(base + "/v1/tokens")).status()).toBe(401);
    await page.goto(base + "/settings/api-keys");
    await page.waitForURL(base + "/login");
    await signIn();
    await page.goto(base + "/tokens");
    await page.waitForURL(base + "/settings/api-keys");
    await heading("Active sessions").waitFor();
    await heading("Project API keys").waitFor();
    expect(await button("Create API key").count()).toBe(0);
    expect((await page.request.get(base + "/v1/me")).status()).toBe(401);
    expect((await page.request.get(base + "/v1/me", { headers: humanHeaders })).status()).toBe(200);
    await page.reload();
    await heading("Active sessions").waitFor();
    await put("one");
    await page.goto(base + "/files");
    await button("Edit draft").waitFor();
    await page.locator('button[aria-haspopup="listbox"]').filter({ hasText: "acme" }).click();
    await page.getByRole("option", { name: /other/ }).click();
    await page.getByText("0 of 0 files in other").waitFor();
    expect(await page.getByText("notes.txt", { exact: true }).count()).toBe(0);
    await button("Log out").click();
    await page.waitForURL(base + "/login");
    expect((await page.request.get(base + "/v1/me")).status()).toBe(401);
  }, 30000);
  it("organization keyboard navigation keeps selection until confirmation and restores focus", async () => {
    await signIn();
    await page.goto(base + "/files");
    await heading("Draft files").waitFor();
    const trigger = organization("acme");
    let switches = 0;
    page.on("request", (r) => {
      if (r.url() === base + "/v1/auth/switch-org") switches++;
    });
    await trigger.press("Enter");
    const selected = orgList().getByRole("option", { selected: true });
    expect(await selected.innerText()).toContain("acme");
    await expectFocus(selected);
    expect(await button("Organization: acme").getAttribute("aria-controls")).toBe(
      await orgList().getAttribute("id"),
    );
    const other = orgList().getByRole("option", { name: "other", exact: true });
    await page.keyboard.press("End");
    await expectFocus(other);
    await page.keyboard.press("Home");
    await expectFocus(selected);
    await page.keyboard.press("ArrowDown");
    await expectFocus(other);
    expect(await other.getAttribute("aria-selected")).toBe("false");
    expect(await selected.innerText()).toContain("acme");
    await accessibility();
    await page.keyboard.press("Escape");
    await expectFocus(trigger);
    expect(await trigger.getAttribute("aria-expanded")).toBe("false");
    await page.keyboard.press("ArrowDown");
    await expectFocus(selected);
    await page.keyboard.press("Space");
    await expectFocus(trigger);
    expect(switches).toBe(0);
    await page.keyboard.press("Space");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.getByText("0 of 0 files in other").waitFor();
    await expectFocus(button("Organization: other"));
    expect(switches).toBe(1);
    await page.keyboard.press("ArrowUp");
    await expectFocus(selected);
    expect(await selected.innerText()).toContain("other");
    await page.keyboard.press("ArrowUp");
    await expectFocus(orgList().getByRole("option", { name: "acme", exact: true }));
    await page.keyboard.press("Escape");
    await expectFocus(button("Organization: other"));
    expect(switches).toBe(1);
  }, 30000);
  it("organization Tab exit closes the popup without changing scope or trapping focus", async () => {
    await signIn();
    const trigger = organization("acme");
    await trigger.press("Enter");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Tab");
    expect(await orgList().count()).toBe(0);
    await expectFocus(page.getByRole("link", { name: "Overview", exact: true }));
    await page.keyboard.press("Shift+Tab");
    await expectFocus(trigger);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Shift+Tab");
    await expectFocus(trigger);
    expect(await orgList().count()).toBe(0);
    expect(await page.getByText(/verified grants in acme/).count()).toBe(1);
  }, 30000);
  it("organization and sign-out controls stay reachable on a phone with a collapsed sidebar preference", async () => {
    await signIn();
    await button("Collapse sidebar").click();
    await button("Organization: acme").press("Enter");
    await orgList().getByRole("option", { name: "other" }).click({ trial: true });
    await page.keyboard.press("Escape");
    await expectFocus(button("Organization: acme"));
    expect(
      await page
        .getByRole("navigation", { name: "Dashboard" })
        .getByRole("link", { name: "Files" })
        .count(),
    ).toBe(1);
    await page.setViewportSize({ width: 360, height: 740 });
    expect(await button("Log out").isVisible()).toBe(true);
    expect(await organization("acme").isVisible()).toBe(true);
    const nav = page.getByRole("navigation", { name: "Dashboard" });
    const links = nav.getByRole("link");
    expect(await links.count()).toBe(7);
    for (const link of await links.all()) {
      const box = await link.boundingBox();
      expect(box && box.x >= 0 && box.x + box.width <= 360).toBe(true);
    }
    await nav.getByRole("link", { name: "Files", exact: true }).press("Enter");
    await heading("Draft files").waitFor();
    await organization("acme").press("Enter");
    await page.keyboard.press("ArrowDown");
    const other = orgList().getByRole("option", { name: /other/ });
    await expectFocus(other);
    await other.click({ trial: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await accessibility();
    await page.keyboard.press("Space");
    await page.getByText("0 of 0 files in other").waitFor();
    await expectFocus(button("Organization: other"));
    const table = page.getByRole("region", { name: "File table" });
    await table.press("ArrowRight");
    await expect.poll(() => table.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    await nav.getByRole("link", { name: "Settings" }).press("Enter");
    const secondary = page.getByRole("navigation", { name: "settings navigation" });
    await secondary.getByRole("link", { name: "API keys & sessions" }).press("Enter");
    await heading("Active sessions").waitFor();
    expect(await secondary.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await button("Log out").press("Enter");
    await page.waitForURL(base + "/login");
    expect((await page.request.get(base + "/v1/me", { headers: humanHeaders })).status()).toBe(401);
  }, 30000);
  it("organization creation is a separate standalone action, never a verified option", async () => {
    await standaloneScreen();
    await page.goto(base + "/users");
    await button("Provision user").waitFor();
    await organization("acme").click();
    expect(await orgList().getByRole("option").count()).toBe(1);
    expect(await orgList().getByRole("button").count()).toBe(0);
    await page.keyboard.press("Tab");
    const add = button("Add new organization");
    await expectFocus(add);
    await page.keyboard.press("Enter");
    const name = page.getByLabel("Organization name");
    await expectFocus(name);
    await page.keyboard.press("Escape");
    await expectFocus(add);
    const created = standaloneSession("new-team");
    const writes: unknown[] = [];
    await page.route(base + "/v1/orgs", (route) => {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ status: 201, json: { org: "new-team" } });
    });
    await page.route(base + "/v1/auth/switch-org", (route) => {
      writes.push(route.request().postDataJSON());
      return route.fulfill({ json: created });
    });
    await page.route(base + "/v1/me", (route) => route.fulfill({ json: created }));
    await add.click();
    await name.fill("acme");
    await button("Create organization").click();
    await page.getByRole("alert").filter({ hasText: "already available" }).waitFor();
    await name.fill("x");
    await button("Create organization").click();
    await page.getByRole("dialog").getByRole("alert").waitFor();
    expect(writes).toEqual([]);
    await name.fill("New-Team");
    await button("Create organization").click();
    await expectFocus(button("Organization: new-team"));
    expect(writes).toEqual([{ name: "new-team" }, { org: "new-team" }]);
    expect(await page.getByRole("dialog").count()).toBe(0);
  }, 30000);
  it("organization creation never switches on an inconsistent receipt or replays writes on recovery", async () => {
    await standaloneScreen();
    await page.goto(base + "/users");
    const posts: string[] = [];
    await page.route(base + "/v1/orgs", (route) => {
      posts.push("create");
      return route.fulfill({ status: 201, json: { org: "private-diagnostic" } });
    });
    await page.route(base + "/v1/auth/switch-org", (route) => {
      posts.push("switch");
      return route.fulfill({ status: 403 });
    });
    await button("Add new organization").click();
    await page.getByLabel("Organization name").fill("new-team");
    await button("Create organization").click();
    await page.getByRole("alert").waitFor();
    expect(await button("Provision user").count()).toBe(0);
    expect(await page.getByText(/private-diagnostic/).count()).toBe(0);
    await button("Return to previous organization").click();
    await button("Provision user").waitFor();
    expect(posts).toEqual(["create"]);
  }, 30000);
  it("organization verification rejects missing current membership on reload before any scoped request", async () => {
    await signIn();
    await page.goto(base + "/users");
    await heading("Your access in acme").waitFor();
    const previous = await (
      await page.request.get(base + "/v1/me", { headers: humanHeaders })
    ).json();
    const requests: string[] = [];
    await page.route(base + "/v1/**", (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/v1/me")
        return route.fulfill({ json: { ...previous, orgs: ["other"] } });
      requests.push(url.pathname);
      return route.abort();
    });
    await page.reload();
    await page.waitForURL(base + "/login");
    expect(requests).toEqual([]);
    expect(await page.getByText(email, { exact: true }).count()).toBe(0);
  }, 30000);
  it("organization switch retires a pending write and old scope before a delayed denial", async () => {
    await signIn();
    await page.goto(base + "/settings/webhooks");
    await page.getByText("No webhook endpoints yet").waitFor();
    const pending = Promise.withResolvers<void>();
    let cancelled = false;
    page.on("requestfailed", (r) => {
      if (r.url() === base + "/v1/webhooks" && r.method() === "POST") cancelled = true;
    });
    await page.route(base + "/v1/webhooks", async (route) => {
      if (route.request().method() === "GET") return route.fallback();
      await pending.promise;
      await route.fulfill({ status: 403 });
    });
    let attempts = 0;
    await page.route(base + "/v1/auth/switch-org", async (route) => {
      attempts++;
      await pending.promise;
      await route.fulfill({
        status: 403,
        json: { error: "PLUTO_FORBIDDEN", message: "private diagnostic" },
      });
    });
    const name = page.getByLabel("Name", { exact: true });
    await name.fill("Old endpoint");
    await page.getByLabel("Endpoint URL").fill("https://fixture.invalid/old");
    const write = page.waitForRequest(base + "/v1/webhooks");
    await button("Add webhook").click();
    await write;
    try {
      const switching = page.waitForRequest(base + "/v1/auth/switch-org");
      await chooseOther();
      await switching;
      expect(await name.count()).toBe(0);
      expect(await page.getByText("Session verified").count()).toBe(0);
      expect(await organization("acme").count()).toBe(0);
      expect(await page.getByText(email, { exact: true }).count()).toBe(0);
      expect(await button("Log out").isEnabled()).toBe(true);
    } finally {
      pending.resolve();
    }
    await page.getByRole("alert").waitFor();
    await expect.poll(() => cancelled).toBe(true);
    expect(await page.getByText(/private diagnostic|PLUTO_FORBIDDEN/).count()).toBe(0);
    expect(await name.count()).toBe(0);
    await expectFocus(button("Check requested organization"));
    await accessibility();
    const checked = page.waitForRequest(base + "/v1/me");
    await button("Return to previous organization").click();
    await checked;
    await expectFocus(button("Organization: acme"));
    expect(await name.inputValue()).toBe("");
    expect(attempts).toBe(1);
  }, 30000);
  it("organization switch rejects a response for the wrong organization without restoring stale views", async () => {
    await signIn();
    await put("one");
    await page.goto(base + "/files");
    await button("Edit draft").waitFor();
    const prior = await (await page.request.get(base + "/v1/me", { headers: humanHeaders })).json();
    await page.route(base + "/v1/auth/switch-org", (route) => route.fulfill({ json: prior }));
    const metadata: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/v1/files-meta/")) metadata.push(r.url());
    });
    await chooseOther();
    await page.getByRole("alert").waitFor();
    expect(await page.getByText("notes.txt", { exact: true }).count()).toBe(0);
    expect(await button("Edit draft").count()).toBe(0);
    const recheck = page.waitForResponse(base + "/v1/me");
    await button("Check requested organization").press("Enter");
    await recheck;
    await page.getByRole("alert").waitFor();
    expect(metadata).toEqual([]);
    await button("Return to previous organization").click();
    await button("Edit draft").waitFor();
    expect(metadata).toHaveLength(1);
  }, 30000);
  it("organization switch waits for current proof, rejects a changed subject and recovers only with fresh grants", async () => {
    await signIn();
    await page.goto(base + "/users");
    await heading("Your access in acme").waitFor();
    const pending = Promise.withResolvers<void>();
    let checks = 0;
    let writes = 0;
    const scopes: string[] = [];
    page.on("request", (r) => {
      if (r.url() === base + "/v1/auth/switch-org") writes++;
      if (r.url().includes("/v1/runtimes/")) scopes.push(r.url());
    });
    await page.route(base + "/v1/me", async (route) => {
      checks++;
      await pending.promise;
      const response = await route.fetch();
      const current = await response.json();
      const grant = { kind: "runtime", org: "other", repo: "api", email, createdAt: Date.now() };
      const grants = [
        { ...grant, runtime: "preview", access: "read" },
        { ...grant, runtime: "production", access: "write" },
      ];
      await route.fulfill({
        json: checks === 1 ? { ...current, subject: "private-subject" } : { ...current, grants },
      });
    });
    try {
      await chooseOther();
      await expect.poll(() => checks).toBe(1);
      expect(await page.getByRole("table").count()).toBe(0);
      expect(await page.getByText(/Your access in/).count()).toBe(0);
      expect(await organization("other").count()).toBe(0);
      expect(scopes).toEqual([]);
    } finally {
      pending.resolve();
    }
    await page.getByRole("alert").waitFor();
    expect(await button("Provision user").count()).toBe(0);
    expect(await page.getByText(/private-subject/).count()).toBe(0);
    expect(scopes).toEqual([]);
    await button("Check requested organization").press("Enter");
    await heading("Your access in other").waitFor();
    await expectFocus(button("Organization: other"));
    expect([writes, checks]).toEqual([1, 2]);
    const rows = page
      .getByRole("table", { name: "Verified grants for this session" })
      .getByRole("row");
    expect(await rows.count()).toBe(3);
    expect(await rows.nth(1).allTextContents()).toEqual(["other/api/preview/**read"]);
    expect(await rows.nth(2).allTextContents()).toEqual(["other/api/production/**write"]);
    expect(await page.getByText("Administrator", { exact: true }).count()).toBe(0);
    await page.setViewportSize({ width: 360, height: 740 });
    await accessibility();
  }, 30000);
  it("organization switch cannot downgrade a scoped response into standalone provisioning", async () => {
    await signIn();
    await page.goto(base + "/users");
    await heading("Your access in acme").waitFor();
    await page.route(base + "/v1/auth/switch-org", async (route) => {
      const current = await (await route.fetch()).json();
      delete current.authority;
      delete current.subject;
      await route.fulfill({ json: current });
    });
    await chooseOther();
    await page.getByRole("alert").or(button("Provision user")).waitFor();
    expect(await button("Provision user").count()).toBe(0);
    expect(await button("Add new organization").count()).toBe(0);
    await page.getByRole("alert").waitFor();
    await button("Check requested organization").click();
    await heading("Your access in other").waitFor();
    expect(await button("Provision user").count()).toBe(0);
  }, 30000);
  it.each(["logout", "identity change", "subject replacement", "session expiry"])(
    "organization switch cannot outlive %s",
    async (exit) => {
      if (exit === "session expiry") await page.clock.install();
      await signIn();
      const pending = Promise.withResolvers<void>();
      const switching = page.waitForRequest(base + "/v1/auth/switch-org");
      let cancelled = false;
      page.on("requestfailed", (r) => {
        if (r.url() === base + "/v1/auth/switch-org") cancelled = true;
      });
      await page.route(base + "/v1/auth/switch-org", async (route) => {
        await pending.promise;
        await route.fulfill({ json: standaloneSession("other") });
      });
      try {
        await chooseOther();
        await switching;
        if (exit === "logout") await button("Log out").click();
        else if (exit === "session expiry")
          await page.clock.fastForward(12 * 60 * 60 * 1000 + 1000);
        else
          await page.evaluate(
            (replace) =>
              Reflect.get(
                window,
                "authChange",
              )(
                replace
                  ? { authenticated: true, record: { subject: "another-subject" } }
                  : { authenticated: false },
              ),
            exit === "subject replacement",
          );
        await page.waitForURL(base + "/login");
      } finally {
        pending.resolve();
      }
      await expect.poll(() => cancelled).toBe(true);
      await button("Continue with Keyname").waitFor();
      expect(await page.getByText(email, { exact: true }).count()).toBe(0);
      expect(await organization("other").count()).toBe(0);
    },
    30000,
  );
  it("rejects a mismatched session list, discards actions on denial and retries with verified rows", async () => {
    await signIn();
    const listing = await page.request.get(base + "/v1/tokens", { headers: humanHeaders });
    expect(listing.status()).toBe(200);
    const rows = await listing.json();
    expect(rows.sessions).toHaveLength(1);
    const foreign = {
      ...rows.sessions[0],
      id: "foreign-id01",
      org: "other",
      scopes: [{ path: "other/_session", access: "read" }],
    };
    let response = { status: 200, json: { ...rows, sessions: [...rows.sessions, foreign] } };
    await page.route(base + "/v1/tokens", (route) => route.fulfill(response));
    await page.goto(base + "/settings/api-keys");
    const alert = page.getByRole("alert").filter({ hasText: "Could not verify" });
    const refresh = button("Refresh credentials");
    await heading("Active sessions").waitFor();
    await alert.or(page.getByText(foreign.id, { exact: true })).waitFor();
    expect(await page.getByText(foreign.id, { exact: true }).count()).toBe(0);
    expect(await button("Revoke").count()).toBe(0);
    for (const invalid of [
      { ...rows, sessions: [{ ...foreign, id: rows.sessions[0].id }] },
      { ...rows, sessions: [{ ...rows.sessions[0], label: "keyname:other-subject" }] },
      { ...rows, sessions: [{ ...rows.sessions[0], userEmail: "other@example.invalid" }] },
      { ...rows, sessions: [rows.sessions[0], rows.sessions[0]] },
      { ...rows, tokens: [rows.sessions[0]] },
      { ...rows, sessions: [] },
      { ...rows, sessions: [{ ...rows.sessions[0], revokedAt: Date.now() }] },
      {
        ...rows,
        tokens: [
          {
            ...rows.sessions[0],
            id: "local_key-01",
            label: "local only",
            scopes: [{ path: "acme/**", access: "read" }],
          },
        ],
      },
    ]) {
      response = { status: 200, json: invalid };
      const received = page.waitForResponse(base + "/v1/tokens");
      await refresh.click();
      await received;
      await alert.waitFor();
      expect(await button("Revoke").count()).toBe(0);
    }
    response = { status: 200, json: rows };
    await refresh.click();
    await button("Revoke").click();
    const dialog = page.getByRole("dialog", { name: "Revoke session" });
    await dialog.waitFor();
    expect((await dialog.textContent())?.includes(subject)).toBe(false);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    response = { status: 403, json: { error: "PLUTO_FORBIDDEN", message: "private fixture" } };
    await refresh.click();
    await alert.waitFor();
    expect(await button("Revoke").count()).toBe(0);
    expect(await page.getByText(rows.sessions[0].id, { exact: true }).count()).toBe(0);
    expect(await page.getByText("private fixture").count()).toBe(0);
    response = { status: 200, json: rows };
    await refresh.click();
    await button("Revoke").waitFor();
    await accessibility();
  }, 30000);
  it("drops a session review after a failed revocation and rechecks the current scope", async () => {
    await signIn();
    await page.goto(base + "/settings/api-keys");
    await button("Revoke").click();
    const dialog = page.getByRole("dialog", { name: "Revoke session" });
    await dialog.waitFor();
    const deny = { status: 403, json: { error: "PLUTO_FORBIDDEN", message: "private fixture" } };
    await page.route(base + "/v1/tokens**", (route) => route.fulfill(deny));
    await button("Revoke session").click();
    await page.getByRole("alert").filter({ hasText: "Could not verify" }).waitFor();
    expect(await dialog.count()).toBe(0);
    expect(await button("Revoke").count()).toBe(0);
    expect(await page.getByText("private fixture").count()).toBe(0);
    await page.unroute(base + "/v1/tokens**");
    await button("Refresh credentials").click();
    await button("Revoke").click();
    await button("Revoke session").click();
    await page.waitForURL(base + "/login");
    expect((await page.request.get(base + "/v1/me", { headers: humanHeaders })).status()).toBe(401);
  }, 30000);
  it("reviews standalone grants, resets broad confirmation and clears the one-time key", async () => {
    await standaloneScreen();
    const id = "local_key-01";
    const createdAt = Date.now();
    let issued = false;
    const record = {
      id,
      org: "acme",
      label: "fixture",
      service: null,
      userEmail: email,
      scopes: [{ path: "acme/portal/**", access: "write" }],
      createdAt,
      expiresAt: createdAt + 86_400_000,
      revokedAt: null as number | null,
    };
    const changes: unknown[] = [];
    await page.route(base + "/v1/tokens**", (route) => {
      const request = route.request();
      if (request.method() === "GET")
        return route.fulfill({ json: { tokens: issued ? [record] : [], sessions: [] } });
      if (request.method() === "DELETE") {
        record.revokedAt = Date.now();
        return route.fulfill({ status: 204 });
      }
      changes.push(request.postDataJSON());
      if (request.method() === "POST") {
        issued = true;
        return route.fulfill({ json: { record, token: `plt_${id}_${"x".repeat(32)}` } });
      }
      record.scopes = request.postDataJSON().scopes;
      return route.fulfill({ json: { record } });
    });
    await page.goto(base + "/settings/api-keys");
    await button("Create API key").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name", { exact: true }).fill(record.label);
    const repo = dialog.getByLabel("Repository", { exact: true });
    await repo.fill("first");
    await dialog.getByRole("switch", { name: "Read" }).click();
    const submit = dialog.getByRole("button", { name: "Create API key" });
    expect(await submit.isDisabled()).toBe(true);
    await dialog.getByRole("switch", { name: "Write" }).click();
    const confirm = dialog.getByRole("checkbox");
    await confirm.check();
    await repo.fill("portal");
    expect(await confirm.isChecked()).toBe(false);
    await submit.click();
    expect(changes).toHaveLength(0);
    await confirm.check();
    await dialog.getByLabel("Expiration").selectOption("86400");
    await submit.click();
    const value = page.getByRole("textbox", { name: "API key", exact: true });
    await value.waitFor();
    expect(changes).toEqual([
      {
        label: "fixture",
        scopes: [{ path: "acme/portal/**", access: "write" }],
        confirmBroadWrite: true,
        expiresSeconds: 86400,
      },
    ]);
    await button("Done").click();
    await page.getByText(/Expires within 7 days/).waitFor();
    expect(await value.count()).toBe(0);
    expect(
      await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes("plt_")),
    ).toBe(false);
    await button("Edit").click();
    expect(await dialog.getByRole("switch", { name: "Read" }).isChecked()).toBe(false);
    await dialog.getByLabel("Runtime (optional)").fill("dev");
    expect(await confirm.count()).toBe(0);
    await button("Save permissions").click();
    await dialog.waitFor({ state: "hidden" });
    await page.getByText("acme/portal/dev/**", { exact: true }).waitFor();
    expect(changes[1]).toEqual({
      scopes: [{ path: "acme/portal/dev/**", access: "write" }],
      confirmBroadWrite: false,
    });
    await button("Revoke").click();
    await button("Revoke API key").click();
    await page.getByText("Revoked", { exact: true }).waitFor();
    expect(await button("Edit").isDisabled()).toBe(true);
    expect(await button("Revoke").isDisabled()).toBe(true);
    await page.route(base + "/v1/tokens", (route) => route.fulfill({ status: 403 }));
    await button("Refresh credentials").click();
    await page.getByRole("alert").filter({ hasText: "Could not verify" }).waitFor();
    expect(await button("Create API key").count()).toBe(0);
    expect(await page.getByText(id, { exact: true }).count()).toBe(0);
  }, 30000);
  it("does not render standalone provisioning responses or remote error details", async () => {
    await standaloneScreen();
    const address = "new@example.invalid";
    let allow = false;
    await page.route(base + "/v1/users", (route) =>
      route.fulfill(
        allow
          ? { json: { user: { email: address, internal: "private fixture" } } }
          : { status: 403, json: { error: "PLUTO_FORBIDDEN", message: "private fixture" } },
      ),
    );
    await page.goto(base + "/users");
    await button("Provision user").click();
    const dialog = page.getByRole("dialog", { name: "Provision local user" });
    const submit = dialog.getByRole("button", { name: "Provision user" });
    await dialog.getByLabel("Email").fill(address);
    await submit.click();
    await dialog.getByRole("alert").waitFor();
    expect(await page.getByText(/private fixture/).count()).toBe(0);
    allow = true;
    await submit.click();
    await page.getByText(/Standalone user provisioned/).waitFor();
    expect(await page.getByText(/private fixture/).count()).toBe(0);
    expect(await dialog.count()).toBe(0);
  }, 30000);
  it("shows app-scoped access without legacy provisioning and clears the screen on an identity change", async () => {
    await signIn();
    await page.goto(base + "/users");
    await heading("Your access in acme").waitFor();
    await page
      .getByRole("table", { name: "Verified grants for this session" })
      .getByText("acme/**")
      .waitFor();
    expect(await button("Provision user").count()).toBe(0);
    await page.locator('button[aria-haspopup="listbox"]').filter({ hasText: "acme" }).click();
    expect(await page.getByText("Add new organization").count()).toBe(0);
    const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
    expect([proof, application].some((value) => storage.includes(value))).toBe(false);
    await page.evaluate(() =>
      Reflect.get(
        window,
        "authChange",
      )({ authenticated: true, record: { subject: "someone-else" } }),
    );
    await page.waitForURL(base + "/login");
    expect(await page.getByText(email, { exact: true }).count()).toBe(0);
  }, 30000);
  it("explains read-only access, requests review and discards the result on an organization change", async () => {
    await signIn();
    await put("fixture");
    revokeGrant(db, { email, org: "acme" });
    grantRuntime(db, { email, org: "acme", repo: "portal", runtime: "dev", access: "read" });
    await page.goto(base + "/users");
    await page.getByLabel("Check runtime access").selectOption(prefix);
    await page.getByText("Local write grant required").waitFor();
    await page.getByLabel("Requested duration").selectOption("4");
    await button("Request temporary write access").click();
    await page.getByText(/No access was granted/).waitFor();
    expect(recentAudit(db, "acme").filter((e) => e.action === "access_request")).toHaveLength(1);
    expect(
      (
        await page.request.get(base + `/v1/runtimes/${prefix}/write-policy`, {
          headers: humanHeaders,
        })
      ).status(),
    ).toBe(403);
    await page.locator('button[aria-haspopup="listbox"]').filter({ hasText: "acme" }).click();
    await page.getByRole("option", { name: /other/ }).click();
    await heading("Your access in other").waitFor();
    expect(await page.getByText(/No access was granted/).count()).toBe(0);
    expect(await page.getByText(prefix, { exact: true }).count()).toBe(0);
  }, 30000);
  it("previews read-only deployment permissions from verified published history without issuing a key", async () => {
    await signIn();
    await put("fixture");
    await releases();
    await publish();
    const requests: string[] = [];
    page.on("request", (req) => {
      const url = new URL(req.url());
      if (url.origin === base && (req.method() !== "GET" || url.pathname.startsWith("/v1/files/")))
        requests.push(req.method());
    });
    await page.goto(base + "/repos");
    await button("Read-only deployment").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Authorized runtime").selectOption(prefix);
    await dialog.getByText(`--version=${history()[0].hash}`, { exact: false }).waitFor();
    for (const label of ["dotlocker:metadata:read", "dotlocker:secrets:read", `${prefix}/**`])
      expect(await dialog.getByText(label, { exact: true }).count()).toBe(1);
    expect(await dialog.getByText(/:write/).count()).toBe(0);
    const plan = await dialog.locator("pre").textContent();
    await button("Done").click();
    await page.goto(base + "/settings/integrations");
    await button("Review Sandblocks permissions").click();
    await dialog.getByLabel("Authorized runtime").selectOption(prefix);
    expect(await dialog.locator("pre").first().textContent()).toEqual(plan);
    await dialog.getByText("dotlocker doctor --runtime=dev --json", { exact: true }).waitFor();
    await dialog
      .getByRole("alert")
      .filter({ hasText: "does not match the managed single-file" })
      .waitFor();
    await button("Done").click();
    await button("Review MCP permissions").click();
    await dialog.getByLabel("Authorized runtime").selectOption(prefix);
    await dialog.getByText("dotlocker:metadata:read", { exact: true }).waitFor();
    expect(await dialog.textContent()).not.toMatch(/secrets:read|dotlocker pull|DOTLOCKER_TOKEN/);
    expect(await dialog.textContent()).toContain("dotlocker-mcp");
    expect(requests).toEqual([]);
  }, 30000);
  it("discards storage paths when refresh returns an unrelated organization or loses access", async () => {
    await signIn();
    await put("fixture");
    await page.goto(base + "/storage");
    await page.getByText("No missing projection paths.").waitFor();
    let allowed = true;
    await page.route("**/v1/operations/storage", (route) =>
      allowed
        ? route.fulfill({
            json: {
              org: "other",
              backend: "filesystem",
              connected: true,
              files: 1,
              bytes: 7,
              objects: 0,
              missing: ["other/app/dev/not-visible"],
              orphaned: [],
              checkedAt: Date.now(),
            },
          })
        : route.fulfill({
            status: 403,
            json: { error: "PLUTO_FORBIDDEN", message: "not-visible" },
          }),
    );
    for (const visible of [true, false]) {
      allowed = visible;
      const response = page.waitForResponse((res) => res.url().endsWith("/v1/operations/storage"));
      await button("Run check").click();
      await response;
      await page.getByRole("alert").filter({ hasText: "Could not verify storage paths" }).waitFor();
      expect(await page.getByText(/not-visible|No missing projection paths/).count()).toBe(0);
    }
  }, 30000);
  it("reviews signed delivery failures, confirms replay, and clears diagnostics on organization change", async () => {
    await signIn();
    await page.goto(base + "/settings/webhooks");
    await page.getByLabel("Name", { exact: true }).fill("Release fixture");
    await page.getByLabel("Endpoint URL").fill("https://example.test/events");
    await page.getByLabel("File uploads").check();
    await button("Add webhook").click();
    const signingField = page.getByRole("textbox", { name: "Signing secret", exact: true });
    await signingField.waitFor();
    await button("Done").click();
    await put("fixture");
    expect(await webhookBatch({ db }, async () => 403)).toBe(1);
    await button("Deliveries").click();
    const table = page.getByRole("table", { name: "Delivery attempts" });
    await table.getByText("HTTP 403").waitFor();
    expect(await signingField.count()).toBe(0);
    expect(
      await page.evaluate(() =>
        [localStorage, sessionStorage].some((storage) =>
          JSON.stringify(storage).includes("plwhsec_"),
        ),
      ),
    ).toBe(false);
    await button("Pause").click();
    await button("Enable").waitFor();
    expect(await button("Replay").count()).toBe(0);
    await button("Enable").click();
    await button("Replay").click();
    await button("Cancel").click();
    expect(await webhookBatch({ db }, async () => 200)).toBe(0);
    await button("Replay").click();
    await button("Queue replay").click();
    await table.getByText("Pending").waitFor();
    expect(await webhookBatch({ db }, async () => 204)).toBe(1);
    await button("Refresh deliveries").click();
    await table.getByText("Delivered").waitFor();
    await page.locator('button[aria-haspopup="listbox"]').filter({ hasText: "acme" }).click();
    await page.getByRole("option", { name: /other/ }).click();
    await page.getByText("No webhook endpoints yet").waitFor();
    expect(await table.count()).toBe(0);
    expect(await page.getByText("Release fixture").count()).toBe(0);
  }, 30000);
  it("hides delivery settings on access denial without echoing remote details", async () => {
    await signIn();
    await page.route(base + "/v1/webhooks", (route) =>
      route.fulfill({
        status: 403,
        json: { error: "PLUTO_FORBIDDEN", message: "private diagnostic" },
      }),
    );
    await page.goto(base + "/settings/webhooks");
    await page.getByRole("alert").filter({ hasText: "administrator access" }).waitFor();
    expect(await button("Add webhook").isDisabled()).toBe(true);
    expect(await button("Deliveries").count()).toBe(0);
    expect(await page.getByText("private diagnostic").count()).toBe(0);
    expect(await button("Replay").count()).toBe(0);
  }, 30000);
  it("distinguishes a running candidate from a newer head and drops unrelated observations", async () => {
    await signIn();
    const draft = async (letter: string) => {
      const response = await page.request.put(base + path.replace("notes.txt", ".env"), {
        headers: { ...humanHeaders, "content-type": "application/octet-stream" },
        data: Buffer.from(`EXAMPLE=encrypted:${letter.repeat(128)}`),
      });
      expect(response.status()).toBe(204);
      await releases();
      await publish();
      return history()[0];
    };
    const first = await draft("a");
    await page.getByText("Candidate vs. process: unknown").waitFor();
    const second = await draft("b");
    const prepared = {
      org: "acme",
      repo: "portal",
      runtime: "dev",
      version: first.hash,
      sha256: first.files[0].sha256,
      candidate: "approved-1",
      revision: "a".repeat(40),
      preparedAt: Date.now(),
    };
    const running = { ...prepared, loadedAt: Date.now(), observedAt: Date.now() };
    observation = { prepared, running };
    await button("Refresh").click();
    await page.getByText("Candidate vs. process: current").waitFor();
    expect(await page.locator(`a[href="#snapshot-${first.hash}"]`).count()).toBe(2);
    observation = {
      prepared: {
        ...prepared,
        version: second.hash,
        sha256: second.files[0].sha256,
        candidate: "approved-2",
      },
      running,
    };
    await button("Refresh").click();
    await page.getByText("Candidate vs. process: drifted").waitFor();
    observation = { prepared, running: { ...running, runtime: "prod", candidate: "out-of-scope" } };
    await button("Refresh").click();
    await page.getByText("Candidate vs. process: unknown").waitFor();
    expect(await page.getByText(/out-of-scope/).count()).toBe(0);
  }, 30000);
  it("removes draft names and actions on a denied refresh and allows a verified retry", async () => {
    await signIn();
    await put("one");
    await page.goto(base + "/files");
    await button("Edit draft").waitFor();
    await page.route(
      "**/v1/files-meta/acme?view=draft",
      (route) =>
        route.fulfill({ status: 403, json: { error: "PLUTO_FORBIDDEN", message: "not-visible" } }),
      { times: 1 },
    );
    await button("Refresh").click();
    await page.getByRole("alert").filter({ hasText: "Could not load files" }).waitFor();
    expect(await page.getByText(/notes\.txt|not-visible|0 of 0 files|No files match/).count()).toBe(
      0,
    );
    expect(await button("Edit draft").count()).toBe(0);
    expect(await button("Download").count()).toBe(0);
    expect(
      await page
        .locator("option")
        .filter({ hasText: /^portal$/ })
        .count(),
    ).toBe(0);
    await button("Refresh").click();
    await button("Edit draft").waitFor();
    expect(await page.getByText("notes.txt", { exact: true }).count()).toBe(1);
  }, 30000);
  it("drops runtime selectors and release details if the authority denies an inventory refresh", async () => {
    await signIn();
    await put("one");
    await releases();
    await page.route(
      "**/v1/runtimes/acme",
      (route) =>
        route.fulfill({ status: 403, json: { error: "PLUTO_FORBIDDEN", message: "not-visible" } }),
      { times: 1 },
    );
    await button("Refresh").click();
    await button("Retry").waitFor();
    expect(
      await page
        .locator("option")
        .filter({ hasText: /^(portal|dev)$/ })
        .count(),
    ).toBe(0);
    expect(await heading("Release history").count()).toBe(0);
    await button("Retry").click();
    await page.getByLabel("Repository", { exact: true }).selectOption("portal");
    await page.getByLabel("Runtime", { exact: true }).selectOption("dev");
    await heading("Release history").waitFor();
  }, 30000);
  it("edits a draft without changing the published view, compares and appends a restore", async () => {
    await signIn();
    await put("one");
    await releases();
    await publish();
    const first = history()[0];
    await page.goto(base + "/files");
    await button("Edit draft").click();
    const editor = page.getByLabel("Draft contents");
    await editor.waitFor();
    expect(await editor.inputValue()).toBe("one");
    await editor.fill("two");
    await button("Save draft").click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await page.getByLabel("File revision").selectOption("published");
    await page.getByText(`version ${first.shortHash}`, { exact: false }).waitFor();
    expect(await button("Edit draft").count()).toBe(0);
    expect(await button("Share publicly").count()).toBe(0);
    const download = page.waitForEvent("download");
    await button("Download").click();
    expect(readFileSync(await (await download).path(), "utf8")).toBe("one");
    await releases();
    await publish();
    await heading("Compare snapshots").waitFor();
    const second = history()[0];
    await page
      .locator("tr")
      .filter({ hasText: first.shortHash })
      .getByRole("button", { name: "Restore", disabled: false })
      .click();
    await button("Create restored head").click();
    await expect.poll(() => history().length).toBe(3);
    expect(history()[0]).toMatchObject({
      parentHash: second.hash,
      restoredFrom: first.hash,
      treeHash: first.treeHash,
    });
  }, 30000);
  it("rejects publication if a competing writer changes the reviewed draft", async () => {
    await signIn();
    await put("one");
    await releases();
    await button("Review draft").click();
    await put("two");
    await button("Publish reviewed draft").click();
    await page.getByRole("alert").filter({ hasText: "Refresh and review" }).waitFor();
    expect(history()).toHaveLength(0);
  }, 30000);
  it("cancels a pending read and keeps keyboard focus when switching file revisions", async () => {
    await signIn();
    await put("one");
    await page.goto(base + "/files");
    const revision = page.getByLabel("File revision");
    const pending = Promise.withResolvers<void>();
    await page.route(base + path, async (route) => {
      await pending.promise;
      await route.fulfill({ body: "one" });
    });
    const read = page.waitForRequest(base + path);
    let aborted = false;
    page.on("requestfailed", (request) => {
      if (request.url() === base + path) aborted = true;
    });
    try {
      await button("Edit draft").press("Enter");
      await read;
      await revision.focus();
      await revision.selectOption("published");
      await heading("Published files").waitFor();
    } finally {
      pending.resolve();
    }
    await expect.poll(() => aborted).toBe(true);
    await expectFocus(revision);
    expect(await page.getByRole("dialog").count()).toBe(0);
    await revision.selectOption("draft");
    await heading("Draft files").waitFor();
    await expectFocus(revision);
  }, 30000);
  it("clears retired file filters before offering a new upload destination", async () => {
    await signIn();
    await put("one");
    await page.goto(base + "/files");
    await page.getByLabel("Filter by repository").selectOption("portal");
    await page.getByLabel("Filter by runtime").selectOption("dev");
    await page.route("**/v1/files-meta/acme?view=draft", (route) =>
      route.fulfill({ json: { files: [] } }),
    );
    await button("Refresh").click();
    await page.getByText("0 of 0 files in acme").waitFor();
    await button("Add file").click();
    await expectFocus(page.locator("#upload-repo"));
    expect(await page.locator("#upload-repo").inputValue()).toBe("");
    expect(await page.locator("#upload-runtime").inputValue()).toBe("");
  }, 30000);
  it("reconfirms queued overwrites and reloads the saved subset after an interrupted upload", async () => {
    await signIn();
    await put("one");
    await page.goto(base + "/files");
    await page.getByLabel("Filter by repository").selectOption("portal");
    await page.getByLabel("Filter by runtime").selectOption("dev");
    await button("Add file").press("Enter");
    await expectFocus(page.locator("#upload-repo"));
    expect(await page.locator("#upload-repo").inputValue()).toBe("portal");
    expect(await page.locator("#upload-runtime").inputValue()).toBe("dev");
    await page.locator("#local-file").setInputFiles([
      { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("two") },
      { name: "second.txt", mimeType: "text/plain", buffer: Buffer.from("three") },
    ]);
    const writes: string[] = [];
    page.on("request", (request) => {
      if (request.method() !== "PUT") return;
      const headers = request.headers();
      writes.push(
        headers["if-match"] ? "replace" : headers["if-none-match"] === "*" ? "create" : "unguarded",
      );
    });
    await page.route(base + path.replace("notes.txt", "second.txt"), (route) =>
      route.fulfill({
        status: 403,
        json: { error: "PLUTO_FORBIDDEN", message: "private fixture" },
      }),
    );
    const upload = button("Upload 2 files");
    const declined = page.waitForEvent("dialog");
    await Promise.all([upload.click(), declined.then((dialog) => dialog.dismiss())]);
    await upload.waitFor();
    expect(writes).toEqual([]);
    page.once("dialog", (dialog) => dialog.accept());
    await upload.click();
    await page.getByRole("alert").filter({ hasText: "Earlier files" }).waitFor();
    expect(writes).toEqual(["replace", "create"]);
    expect(await page.getByRole("dialog").count()).toBe(0);
    expect(await page.getByText(/second\.txt|private fixture/).count()).toBe(0);
    await expectFocus(button("Add file"));
    await button("Edit draft").click();
    expect(await page.getByLabel("Draft contents").inputValue()).toBe("two");
  }, 30000);
  it("opens, cancels and saves a draft with the keyboard without losing the row", async () => {
    await signIn();
    await put("one");
    await page.goto(base + "/files");
    const edit = button("Edit draft");
    const contents = page.getByLabel("Draft contents");
    await edit.press("Enter");
    await expectFocus(contents);
    await page.keyboard.press("Tab");
    await expectFocus(button("Cancel"));
    await page.keyboard.press("Tab");
    await expectFocus(button("Close"));
    await page.keyboard.press("Shift+Tab");
    await expectFocus(button("Cancel"));
    await page.keyboard.press("Escape");
    await expectFocus(edit);
    await page.keyboard.press("Enter");
    await expectFocus(contents);
    await contents.fill("two");
    await accessibility();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expectFocus(button("Save draft"));
    await page.keyboard.press("Enter");
    await contents.waitFor({ state: "hidden" });
    await expectFocus(edit);
    await page.keyboard.press("Enter");
    expect(await contents.inputValue()).toBe("two");
  }, 30000);
  it("keeps grid deletion keyboard-safe and returns to search when the row disappears", async () => {
    await signIn();
    await put("one");
    await page.goto(base + "/files");
    await button("grid view").press("Enter");
    const card = page.getByRole("article");
    expect(await card.evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
    const remove = button("Delete draft");
    await remove.press("Enter");
    await page.getByRole("dialog", { name: "Delete draft file" }).waitFor();
    await accessibility();
    await expectFocus(button("Cancel"));
    await page.keyboard.press("Escape");
    await expectFocus(remove);
    await page.keyboard.press("Enter");
    await expectFocus(button("Cancel"));
    await page.keyboard.press("Tab");
    await expectFocus(button("Delete file"));
    await page.keyboard.press("Enter");
    await page.getByText("0 of 0 files in acme").waitFor();
    await expectFocus(page.getByLabel("Search files"));
    expect(await card.count()).toBe(0);
  }, 30000);
  it("discards a denied edit and its contents before allowing a verified retry", async () => {
    await signIn();
    await put("one");
    await page.goto(base + "/files");
    await button("Edit draft").click();
    await page.getByLabel("Draft contents").fill("unsaved");
    const denial = { status: 403, json: { error: "PLUTO_FORBIDDEN", message: "private fixture" } };
    await page.route(base + path, (route) => route.fulfill(denial), { times: 1 });
    await page.route("**/v1/files-meta/acme?view=draft", (route) => route.fulfill(denial), {
      times: 1,
    });
    await button("Save draft").click();
    await page.getByText(/Could not save file|Could not load files/).waitFor();
    expect(await page.getByRole("dialog").count()).toBe(0);
    await page.getByRole("alert").filter({ hasText: "Could not load files" }).waitFor();
    expect(await page.getByText(/notes\.txt|unsaved|private fixture/).count()).toBe(0);
    expect(await button("Edit draft").count()).toBe(0);
    await button("Refresh").click();
    await button("Edit draft").click();
    expect(await page.getByLabel("Draft contents").inputValue()).toBe("one");
  }, 30000);
  it("retires a stale delete review and loads the competing writer's revision", async () => {
    await signIn();
    await put("one");
    await page.goto(base + "/files");
    await button("Delete draft").click();
    await put("two");
    const deletion = page.waitForResponse((r) => r.request().method() === "DELETE");
    await button("Delete file").click();
    expect((await deletion).status()).toBe(409);
    await page.getByText(/Could not delete file/).waitFor();
    expect(await page.getByRole("dialog").count()).toBe(0);
    await page.getByRole("alert").filter({ hasText: "Refresh and review" }).waitFor();
    await button("Edit draft").click();
    expect(await page.getByLabel("Draft contents").inputValue()).toBe("two");
  }, 30000);
  it("reports a denied clipboard write without exposing a public URL or browser details", async () => {
    await signIn();
    await put("one");
    await page.goto(base + "/files");
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async () => {
            throw new Error("private browser detail");
          },
        },
      });
    });
    page.once("dialog", (dialog) => dialog.accept());
    await button("Share publicly").click();
    await page.getByRole("button", { name: "Public · copy URL", disabled: false }).press("Enter");
    await page.getByRole("alert").filter({ hasText: "Could not copy" }).waitFor();
    expect(await page.getByText(/private browser detail|\/public\//).count()).toBe(0);
    await button("Make private").click();
    await button("Share publicly").waitFor();
    expect(await button("Public · copy URL").count()).toBe(0);
  }, 30000);
  it("does not offer copy or sharing for a contradictory managed file listing", async () => {
    await signIn();
    await put("one");
    const listing = "/v1/files-meta/acme?view=draft";
    const response = await page.request.get(base + listing, { headers: humanHeaders });
    const { files } = await response.json();
    expect(files).toHaveLength(1);
    await page.route(base + listing, (route) =>
      route.fulfill({
        json: { files: [{ ...files[0], managed: true, publicUrl: `/public/${"a".repeat(32)}` }] },
      }),
    );
    await page.goto(base + "/files");
    await page.getByText(/Could not load files|1 of 1 files/).waitFor();
    expect(
      await page.getByRole("button", { name: /copy URL|make private|share publicly/i }).count(),
    ).toBe(0);
    await page.getByRole("alert").filter({ hasText: "Could not load files" }).waitFor();
  }, 30000);
  it("preflights private inputs, traps dialog focus and restores keyboard focus", async () => {
    await signIn();
    await page.goto(base + "/files");
    await button("Add file").focus();
    await button("Add file").click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    await expectFocus(page.locator("#upload-repo"));
    await page.keyboard.press("Shift+Tab");
    await expectFocus(button("Close"));
    await page.keyboard.press("Shift+Tab");
    await expectFocus(button("Cancel"));
    expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true);
    await page.locator("#upload-repo").fill("portal");
    await page.locator("#upload-runtime").fill("dev");
    await page
      .locator("#local-file")
      .setInputFiles({ name: ".env.keys", mimeType: "text/plain", buffer: Buffer.alloc(0) });
    let writes = 0;
    page.on("request", (r) => {
      if (r.method() === "PUT") writes++;
    });
    await button("Upload 1 file").click();
    await dialog.getByText(/private key or credential/i).waitFor();
    expect(writes).toBe(0);
    expect(await dialog.getByRole("alert").count()).toBe(1);
    await accessibility();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    expect(await button("Add file").evaluate((el) => document.activeElement === el)).toBe(true);
  }, 30000);
  it("checks dashboard keyboard, contrast and accessible names with reduced motion", async () => {
    await signIn();
    await page.goto(base + "/files");
    await page.getByText("0 of 0 files in acme").waitFor();
    await page.getByRole("table", { name: "Draft files" }).waitFor();
    expect(await page.locator(".pl-page-enter").evaluate((e) => e.getAnimations().length)).toBe(0);
    await accessibility();
    await button("Switch to light mode").press("Enter");
    await page.locator('html[data-mode="light"]').waitFor();
    await expectFocus(button("Switch to dark mode"));
    expect(await button("Add file").evaluate((el) => getComputedStyle(el).transitionDuration)).toBe(
      "0s",
    );
    await accessibility();
  }, 30000);
  it("checks the built public site without contacting its identity provider", async () => {
    await page.goto("https://site.invalid/");
    await button("Open console").waitFor();
    expect(
      await page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior),
    ).toBe("auto");
    await page.keyboard.press("Tab");
    await expectFocus(page.getByRole("link", { name: "Platform" }));
    await page.keyboard.press("Tab");
    const mode = button("Switch to light mode");
    await expectFocus(mode);
    expect(await mode.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("solid");
    await accessibility();
    await page.keyboard.press("Enter");
    await page.locator('html[data-mode="light"]').waitFor();
    await expectFocus(button("Switch to dark mode"));
    await accessibility();
  }, 30000);
});
