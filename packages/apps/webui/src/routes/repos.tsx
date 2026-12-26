import { createRoute, Link } from "@tanstack/react-router";
import { useMemo, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { clientNamePattern } from "@dotlocker/shared";
import { DeploymentPreset } from "~webui/features/access/DeploymentPreset";
import { runtimeKey } from "~webui/lib/runtime-queries";
import { AppRoute } from "./app";
import { Dialog } from "~webui/components/Dialog";
import { useSession } from "~webui/lib/session";
import type { FileRecord } from "~webui/lib/api";

export const ReposRoute = createRoute({
  getParentRoute: () => AppRoute,
  path: "/repos",
  component: ReposPage,
});

interface RepoSummary {
  name: string;
  files: number;
  bytes: number;
  updatedAt: number;
  runtimes: string[];
}

function formatBytes(value: number): string {
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 ** 2).toFixed(1)} MB`;
}

function summarize(files: FileRecord[]): RepoSummary[] {
  const values = new Map<string, RepoSummary>();
  for (const file of files) {
    const current = values.get(file.repo) ?? {
      name: file.repo,
      files: 0,
      bytes: 0,
      updatedAt: 0,
      runtimes: [],
    };
    current.files += 1;
    current.bytes += file.size;
    current.updatedAt = Math.max(current.updatedAt, file.updatedAt);
    if (!current.runtimes.includes(file.runtime)) current.runtimes.push(file.runtime);
    values.set(file.repo, current);
  }
  return [...values.values()]
    .map((item) => ({ ...item, runtimes: item.runtimes.sort() }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function ReposPage() {
  const { api, org, server, me } = useSession();
  const scoped = me?.authority === "tenancy";
  const list = useQuery({
    queryKey: [...runtimeKey(org), "repositories", me?.token.id],
    enabled: !!me && me.token.org === org,
    queryFn: ({ signal }) => api.files(org, undefined, undefined, undefined, signal),
  });
  const files = list.isError ? [] : (list.data?.files ?? []);
  const loading = list.isPending;
  const error = list.isError ? "Could not load repositories. Check your organization access." : "";
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<1 | 2>(1);
  const [projectName, setProjectName] = useState("");
  const [runtime, setRuntime] = useState("");
  const [targetDir, setTargetDir] = useState(".locker");
  const [formError, setFormError] = useState("");

  const repositories = useMemo(() => summarize(files), [files]);
  const config = `export default ${JSON.stringify({ org, repo: projectName, runtime, server: server || location.origin, targetDir }, null, 2)};`;

  const openCreateProject = () => {
    setProjectName("");
    setRuntime("");
    setTargetDir(".locker");
    setFormError("");
    setStep(1);
    setOpen(true);
  };

  const createSetup = (event: FormEvent) => {
    event.preventDefault();
    if (
      !clientNamePattern.test(projectName) ||
      !clientNamePattern.test(runtime) ||
      !repositories.some((item) => item.name === projectName && item.runtimes.includes(runtime))
    ) {
      setFormError("Choose an available repository and runtime.");
      return;
    }
    if (
      targetDir
        .split("/")
        .some(
          (part) =>
            !/^[a-zA-Z0-9._-]+$/.test(part) ||
            [".", "..", ".git", ".worktrees", ".sandblocks"].includes(part.toLowerCase()),
        )
    ) {
      setFormError("Choose a relative target directory inside the workspace.");
      return;
    }
    setFormError("");
    setStep(2);
  };

  return (
    <>
      <section className="card p-0">
        <header className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--pl-line)] px-5 py-4">
          <div>
            <h3 className="mb-0">Managed repositories</h3>
            <p className="mb-0 mt-1 text-xs text-[var(--pl-muted)]">
              {loading
                ? "Loading repositories…"
                : `${repositories.length} repositories · ${files.length} files in ${org}`}
            </p>
          </div>
          {scoped ? (
            <button onClick={() => setOpen(true)}>Read-only deployment</button>
          ) : (
            <button onClick={openCreateProject} disabled={!repositories.length || list.isError}>
              Set up client
            </button>
          )}
        </header>

        {error && (
          <div className="mx-5 mt-4 rounded-[var(--pl-radius-xs)] border border-[var(--pl-danger)]/40 bg-[var(--pl-danger)]/5 px-3 py-2 text-xs text-[var(--pl-danger)]">
            {error}
          </div>
        )}

        <div className="grid grid-cols-1 gap-3 p-5 md:grid-cols-2 xl:grid-cols-3">
          {repositories.map((item) => (
            <article
              key={item.name}
              className="rounded-[var(--pl-radius-xs)] border border-[var(--pl-line)] bg-[var(--pl-surface)] p-4 transition-colors hover:border-[var(--pl-line-strong)]"
            >
              <div className="flex items-start gap-3">
                <span
                  className="grid h-9 w-9 shrink-0 place-items-center rounded-[var(--pl-radius-xs)] border border-[var(--pl-line)] bg-[var(--pl-elevated)] font-mono text-sm font-bold text-[var(--pl-primary)]"
                  aria-hidden
                >
                  ◇
                </span>
                <div className="min-w-0 flex-1">
                  <h4 className="m-0 truncate text-sm font-semibold text-[var(--pl-text)]">
                    {item.name}
                  </h4>
                  <p className="mb-0 mt-1 text-xs text-[var(--pl-muted)]">
                    {item.files} files · {formatBytes(item.bytes)}
                  </p>
                </div>
              </div>
              <div className="mt-4 flex min-h-7 flex-wrap gap-1.5">
                {item.runtimes.map((name) => (
                  <span key={name} className="pill">
                    {name}
                  </span>
                ))}
              </div>
              <div className="mt-4 flex items-center justify-between gap-3 border-t border-[var(--pl-line)] pt-3">
                <span className="text-[10px] text-[var(--pl-subtle)]">
                  Updated {new Date(item.updatedAt).toLocaleDateString()}
                </span>
                <Link
                  to="/files"
                  className="text-xs font-semibold text-[var(--pl-primary)] no-underline hover:underline"
                >
                  View files →
                </Link>
              </div>
            </article>
          ))}
          {!loading && !repositories.length && (
            <div className="col-span-full py-12 text-center">
              <p className="m-0 text-sm font-semibold text-[var(--pl-text)]">
                No managed repositories
              </p>
              <p className="mb-0 mt-1 text-xs text-[var(--pl-muted)]">
                {scoped
                  ? "Check project membership and local resource grants."
                  : "Ask a publisher to review a runtime and publish its first snapshot."}
              </p>
            </div>
          )}
        </div>
      </section>

      {open && scoped && <DeploymentPreset onClose={() => setOpen(false)} />}
      {open && !scoped && (
        <Dialog
          title={step === 1 ? "Set up client" : `Set up ${projectName}`}
          onClose={() => setOpen(false)}
        >
          {step === 1 ? (
            <form onSubmit={createSetup}>
              <p className="mt-0 text-sm text-[var(--pl-muted)]">
                Select a readable repository and runtime. Verify a published head before preparing
                files.
              </p>
              <label htmlFor="project-name">Repository</label>
              <select
                id="project-name"
                required
                value={projectName}
                onChange={(event) => {
                  setProjectName(event.target.value);
                  setRuntime("");
                }}
              >
                <option value="">Choose a repository</option>
                {repositories.map((row) => (
                  <option key={row.name} value={row.name}>
                    {row.name}
                  </option>
                ))}
              </select>
              <div className="row">
                <div>
                  <label htmlFor="project-runtime">Runtime</label>
                  <select
                    id="project-runtime"
                    required
                    disabled={!projectName}
                    value={runtime}
                    onChange={(event) => setRuntime(event.target.value)}
                  >
                    <option value="">Choose a runtime</option>
                    {repositories
                      .find((row) => row.name === projectName)
                      ?.runtimes.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="project-directory">Local target directory</label>
                  <input
                    id="project-directory"
                    required
                    value={targetDir}
                    onChange={(event) => setTargetDir(event.target.value)}
                    placeholder=".locker"
                  />
                </div>
              </div>
              {formError && <p className="err mt-3 text-xs">{formError}</p>}
              <div className="actions justify-end border-t border-[var(--pl-line)] pt-4">
                <button type="button" className="secondary" onClick={() => setOpen(false)}>
                  Cancel
                </button>
                <button type="submit">Continue to setup</button>
              </div>
            </form>
          ) : (
            <div>
              <p className="mt-0 text-sm text-[var(--pl-muted)]">
                These steps prepare a read-only client for an existing published runtime. They do
                not create a server-side project.
              </p>
              <ol className="m-0 grid list-none gap-4 p-0">
                <li className="grid grid-cols-[28px_1fr] gap-3">
                  <span className="grid h-7 w-7 place-items-center rounded-full bg-[var(--pl-primary)] text-xs font-bold text-[var(--pl-bg)]">
                    1
                  </span>
                  <div>
                    <b className="text-sm">Install dot.locker</b>
                    <pre className="copybox mt-2">pnpm add @dotlocker/dotlocker</pre>
                  </div>
                </li>
                <li className="grid grid-cols-[28px_1fr] gap-3">
                  <span className="grid h-7 w-7 place-items-center rounded-full bg-[var(--pl-primary)] text-xs font-bold text-[var(--pl-bg)]">
                    2
                  </span>
                  <div>
                    <b className="text-sm">Create config/dotlocker.config.ts</b>
                    <pre className="copybox mt-2">{config}</pre>
                  </div>
                </li>
                <li className="grid grid-cols-[28px_1fr] gap-3">
                  <span className="grid h-7 w-7 place-items-center rounded-full bg-[var(--pl-primary)] text-xs font-bold text-[var(--pl-bg)]">
                    3
                  </span>
                  <div>
                    <b className="text-sm">Create a scoped API key</b>
                    <p className="mb-0 mt-1 text-xs text-[var(--pl-muted)]">
                      Request read-only access to{" "}
                      <code>
                        {org}/{projectName}/{runtime}/**
                      </code>
                      . Bind <code>DOTLOCKER_TOKEN</code> privately outside the repository.
                    </p>
                  </div>
                </li>
                <li className="grid grid-cols-[28px_1fr] gap-3">
                  <span className="grid h-7 w-7 place-items-center rounded-full bg-[var(--pl-primary)] text-xs font-bold text-[var(--pl-bg)]">
                    4
                  </span>
                  <div>
                    <b className="text-sm">Inspect the published head</b>
                    <pre className="copybox mt-2">
                      pnpm exec dotlocker status --config config/dotlocker.config.ts --json
                    </pre>
                  </div>
                </li>
              </ol>
              <div className="actions justify-end border-t border-[var(--pl-line)] pt-4">
                <button className="secondary" onClick={() => setStep(1)}>
                  Back
                </button>
                <button onClick={() => setOpen(false)}>Done</button>
              </div>
            </div>
          )}
        </Dialog>
      )}
    </>
  );
}
