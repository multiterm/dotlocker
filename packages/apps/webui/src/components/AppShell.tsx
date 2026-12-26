import { Link, Outlet, useMatches, useNavigate } from "@tanstack/react-router";
import { Badge, Button, ScrollArea, Separator, Text, cn } from "@dotlocker/ui";
import { DotlockerBrand, ModeToggle, ThemeVariantSelect } from "@dotlocker/ui-shared";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { OrganizationSwitcher } from "~webui/components/OrganizationSwitcher";
import { useSession } from "~webui/lib/session";

declare module "@tanstack/react-router" {
  interface StaticDataRouteOption {
    shellLayout?: "default" | "secondary";
  }
}

interface NavigationItem {
  readonly to: string;
  readonly label: string;
  readonly icon: string;
}

const workspaceNav: readonly NavigationItem[] = [
  { to: "/", label: "Overview", icon: "⌂" },
  { to: "/files", label: "Files", icon: "□" },
  { to: "/releases", label: "Releases", icon: "↗" },
  { to: "/storage", label: "Storage", icon: "▱" },
  { to: "/repos", label: "Repositories", icon: "◇" },
];
const settingsNav: readonly NavigationItem[] = [
  { to: "/settings", label: "Settings", icon: "⚙" },
  { to: "/users", label: "Administration", icon: "◎" },
];

const titles: Record<string, [string, string]> = {
  "/": ["Overview", "Operational status and identity."],
  "/files": ["Files", "Browse and manage runtime-scoped files."],
  "/releases": ["Releases", "Review drafts and immutable snapshots."],
  "/storage": ["Storage", "Compare expected paths with the active storage projection."],
  "/repos": ["Repositories", "Manage projects and runtime repositories."],
};

const sideLink =
  "flex min-h-10 items-center gap-3 rounded-[var(--pl-radius-xs)] border border-transparent px-3 text-sm font-medium text-[var(--pl-muted)] no-underline transition-colors hover:bg-[var(--pl-surface)] hover:text-[var(--pl-text)] max-sm:gap-1 max-sm:px-2 max-sm:text-xs";
const activeSideLink =
  "border-[color-mix(in_srgb,var(--pl-primary)_24%,var(--pl-line))] bg-[var(--pl-surface-2)] !text-[var(--pl-primary)] shadow-[0_1px_2px_rgb(0_0_0/.04)]";

function SidebarIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      aria-hidden
      className="h-4 w-4"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M8 4v16" />
      <path d={collapsed ? "m13 9 3 3-3 3" : "m16 9-3 3 3 3"} />
    </svg>
  );
}

function LogoutIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M10 17l5-5-5-5" />
      <path d="M15 12H3" />
      <path d="M14 3h5a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-5" />
    </svg>
  );
}

function NavigationGroup({
  label,
  items,
  collapsed,
}: {
  label?: string;
  items: readonly NavigationItem[];
  collapsed: boolean;
}) {
  return (
    <div className="max-lg:contents lg:grid lg:gap-1">
      {label && !collapsed && (
        <Text variant="label" className="mb-2 px-2.5 text-[var(--pl-subtle)] max-lg:hidden">
          {label}
        </Text>
      )}
      {items.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          title={collapsed ? item.label : undefined}
          activeOptions={{ exact: item.to !== "/settings", includeSearch: false }}
          className={cn(sideLink, collapsed && "lg:mx-auto lg:w-10 lg:justify-center lg:px-0")}
          activeProps={{ className: activeSideLink }}
        >
          <span className="grid w-4 shrink-0 place-items-center text-[14px]" aria-hidden>
            {item.icon}
          </span>
          <span className={cn(collapsed && "lg:sr-only")}>{item.label}</span>
        </Link>
      ))}
    </div>
  );
}

export function AppShell() {
  const { me, org, server, phase, creating, recheck, enter, signOut } = useSession();
  const navigate = useNavigate();
  const matches = useMatches();
  const pathname = matches.at(-1)?.pathname ?? "/";
  const settingsPage = matches.some((match) => match.staticData.shellLayout === "secondary");
  const [title, subtitle] = titles[pathname] ?? [
    "dot.locker",
    "Runtime-aware file infrastructure.",
  ];
  const [loggingOut, setLoggingOut] = useState(false);
  const [collapsed, setCollapsed] = useState(
    () => localStorage.getItem("dotlocker.sidebar.collapsed") === "1",
  );
  const trigger = useRef<HTMLButtonElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const restoring = useRef(false);
  useEffect(enter, [enter]);
  useLayoutEffect(() => {
    if (restoring.current && document.activeElement === document.body)
      (retry.current ?? trigger.current)?.focus();
    restoring.current = phase === "switching";
  }, [phase]);

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    await signOut();
    await navigate({ to: "/login", replace: true });
  };

  const toggleSidebar = () => {
    localStorage.setItem("dotlocker.sidebar.collapsed", collapsed ? "0" : "1");
    setCollapsed(!collapsed);
  };

  return (
    <>
      <div
        className={cn(
          "grid h-[calc(100vh-3rem)] w-full overflow-hidden bg-[var(--pl-bg)] text-[var(--pl-text)] transition-[grid-template-columns] duration-200 max-lg:h-auto max-lg:min-h-[calc(100vh-3rem)] max-lg:grid-cols-1 max-lg:grid-rows-[auto_1fr] max-lg:overflow-visible",
          collapsed ? "lg:grid-cols-[68px_minmax(0,1fr)]" : "lg:grid-cols-[216px_minmax(0,1fr)]",
        )}
      >
        <aside className="sticky top-0 z-30 flex h-full min-h-0 min-w-0 flex-col border-r border-[var(--pl-line)] bg-[var(--pl-elevated)] max-lg:relative max-lg:h-auto max-lg:border-b max-lg:border-r-0">
          <div
            className={cn(
              "flex h-16 shrink-0 items-center border-b border-[var(--pl-line)] max-lg:h-12 max-lg:px-4",
              collapsed ? "lg:justify-center lg:px-2" : "lg:px-5",
            )}
          >
            <DotlockerBrand className={cn("text-[var(--pl-text)]", collapsed && "lg:hidden")} />
            {collapsed && <DotlockerBrand variant="mark" className="hidden lg:inline-flex" />}
          </div>

          {me && (
            <div
              className={cn("border-b border-[var(--pl-line)] px-3 py-3", collapsed && "lg:px-2")}
            >
              {!collapsed && (
                <Text variant="label" className="mb-2 px-2 text-[var(--pl-subtle)] max-lg:hidden">
                  Organization
                </Text>
              )}
              <OrganizationSwitcher collapsed={collapsed} trigger={trigger} />
            </div>
          )}

          <nav
            aria-label="Dashboard"
            className={cn(
              "pl-scrollbar grid grid-cols-2 content-start gap-1 p-3 sm:grid-cols-3 md:grid-cols-4 lg:min-h-0 lg:flex-1 lg:grid-cols-1 lg:gap-5 lg:overflow-y-auto lg:py-5",
              collapsed && "lg:px-2",
            )}
          >
            <NavigationGroup label="Workspace" items={workspaceNav} collapsed={collapsed} />
            <Separator className="max-lg:hidden" />
            <NavigationGroup items={settingsNav} collapsed={collapsed} />
          </nav>

          {!collapsed && (
            <div className="mx-3 mb-4 rounded-[var(--pl-radius-sm)] border border-[var(--pl-line)] bg-[var(--pl-surface)] p-3.5 max-lg:hidden [@media(max-height:760px)]:hidden">
              <Text variant="title">Need help?</Text>
              <Text className="mt-1 text-xs leading-relaxed text-[var(--pl-muted)]">
                Find setup guides and API references in dot.locker documentation.
              </Text>
              <a
                href="https://github.com/multiterm/dotlocker"
                className="mt-3 inline-flex text-xs font-semibold text-[var(--pl-primary)] no-underline hover:underline"
              >
                View documentation →
              </a>
            </div>
          )}
        </aside>

        <div className="flex h-full min-h-0 min-w-0 flex-col max-lg:h-auto">
          <header className="sticky top-0 z-20 flex min-h-16 flex-wrap items-center justify-between gap-2 border-b border-[var(--pl-line)] bg-[color-mix(in_srgb,var(--pl-elevated)_94%,transparent)] px-5 backdrop-blur-lg max-lg:min-h-14 max-lg:px-3">
            <button
              type="button"
              aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
              title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
              className="grid h-9 w-9 place-items-center rounded-[var(--pl-radius-xs)] border border-[var(--pl-line)] bg-[var(--pl-surface)] text-[var(--pl-muted)] hover:text-[var(--pl-text)] max-lg:hidden"
              onClick={toggleSidebar}
            >
              <SidebarIcon collapsed={collapsed} />
            </button>
            <div className="flex flex-wrap items-center gap-2 max-lg:w-full">
              <ThemeVariantSelect />
              <ModeToggle />
              <div className="ml-1 flex items-center gap-2 border-l border-[var(--pl-line)] pl-3 max-lg:ml-auto">
                {me && (
                  <>
                    <span
                      aria-hidden
                      className="grid h-8 w-8 place-items-center rounded-full bg-[var(--pl-surface-2)] text-xs font-bold text-[var(--pl-primary)] max-lg:hidden"
                    >
                      {me.token.userEmail.slice(0, 2).toUpperCase()}
                    </span>
                    <div className="w-36 min-w-0 max-xl:hidden">
                      <div className="truncate text-xs font-semibold">{me.token.userEmail}</div>
                      <div className="text-[11px] text-[var(--pl-subtle)]">
                        {me.grants.some(
                          (g) => g.kind === "org" && g.org === org && g.access === "admin",
                        )
                          ? "Administrator"
                          : "Scoped access"}
                      </div>
                    </div>
                  </>
                )}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="Log out"
                  title="Log out"
                  className="h-10 px-2 lg:w-10"
                  disabled={loggingOut}
                  onClick={() => void handleLogout()}
                >
                  <LogoutIcon />
                  <span className="lg:hidden">Log out</span>
                </Button>
              </div>
            </div>
          </header>

          <main className="min-h-0 min-w-0 flex-1 overflow-hidden max-lg:overflow-visible">
            <ScrollArea
              className={cn(
                "h-full max-lg:h-auto",
                me && settingsPage
                  ? "!overflow-hidden max-lg:!overflow-visible"
                  : "p-5 max-sm:p-3 xl:p-6",
              )}
            >
              {me && !settingsPage && (
                <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
                  <div>
                    <Text as="h1" variant="page">
                      {title}
                    </Text>
                    <Text className="mt-1 text-[13px] text-[var(--pl-muted)]">{subtitle}</Text>
                  </div>
                  <div className="flex min-w-0 items-center gap-2">
                    <Badge variant="secondary" className="min-w-0">
                      <span className="truncate">{org}</span>
                    </Badge>
                    <Badge variant="secondary" className="hidden sm:inline-flex">
                      API: {server || "same origin"}
                    </Badge>
                  </div>
                </div>
              )}
              {me ? (
                <div key={`${pathname}:${org}:${me.token.id}`} className="pl-page-enter">
                  <Outlet />
                </div>
              ) : phase === "unconfirmed" ? (
                <section className="card mx-auto max-w-xl">
                  <Text as="h1" variant="page">
                    Organization not verified
                  </Text>
                  <p role="alert">
                    We couldn’t confirm the change. Check which organization is active or log out
                    and sign in again.
                  </p>
                  {creating && (
                    <p>The organization may already exist. Check before creating it again.</p>
                  )}
                  <div className="actions">
                    <button ref={retry} onClick={() => recheck("requested")}>
                      Check requested organization
                    </button>
                    <button className="secondary" onClick={() => recheck("previous")}>
                      Return to previous organization
                    </button>
                  </div>
                </section>
              ) : (
                <p role="status">{loggingOut ? "Signing out…" : "Checking session…"}</p>
              )}
            </ScrollArea>
          </main>
        </div>
      </div>

      <footer className="z-40 flex min-h-12 w-full flex-wrap items-center justify-between gap-2 border-t border-[var(--pl-line)] bg-[color-mix(in_srgb,var(--pl-elevated)_96%,transparent)] px-6 py-3 text-[11px] text-[var(--pl-subtle)] backdrop-blur-lg max-sm:px-4">
        <div className="flex items-center gap-3">
          <span className="font-semibold text-[var(--pl-muted)]">
            dot.locker Runtime Infrastructure
          </span>
          <span>v0.2.5</span>
        </div>
        <span>© {new Date().getFullYear()} dot.locker</span>
        {me && <span className="text-[var(--pl-muted)]">Session verified</span>}
      </footer>
    </>
  );
}
