import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PlutoApi, type MeResponse } from "./api";
import {
  openSession,
  sessionBinding,
  switchOrganization,
  verifiedSession,
  type OrganizationChange,
} from "./organization";

type Scope =
  | { phase: "initial" }
  | { phase: "verified"; me: MeResponse; api: PlutoApi }
  | { phase: "switching" | "unconfirmed"; change: OrganizationChange };

interface SessionState {
  server: string;
  org: string;
  me: MeResponse | null;
  api: PlutoApi;
  phase: Scope["phase"];
  creating: boolean;
  signIn(accessToken: string): Promise<void>;
  enter(): () => void;
  changeOrganization(name: string, create?: boolean): void;
  recheck(target: "requested" | "previous"): void;
  signOut(): Promise<void>;
  logout(): void;
}

const SessionContext = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, refetchOnWindowFocus: false },
          mutations: { retry: false, gcTime: 0 },
        },
      }),
  );
  const [account] = useState(() => {
    localStorage.removeItem("dotlocker.server");
    return new PlutoApi("");
  });
  const [scope, setScope] = useState<Scope>({ phase: "initial" });
  const active = useRef<AbortController | null>(null);
  const retire = useCallback(() => {
    active.current?.abort();
    active.current = null;
    client.clear();
  }, [client]);
  const logout = useCallback(() => {
    retire();
    setScope({ phase: "initial" });
    localStorage.removeItem("dotlocker.token");
    localStorage.removeItem("dotlocker.org");
  }, [retire]);

  // One lifetime covers verification and all subsequent reads and mutations.
  // A retired request cannot repopulate the view even if it settles after abort.
  const verify = useCallback(
    async (load: (api: PlutoApi) => Promise<MeResponse>, change?: OrganizationChange) => {
      retire();
      const controller = new AbortController();
      active.current = controller;
      const api = new PlutoApi("", undefined, controller.signal);
      setScope(change ? { phase: "switching", change } : { phase: "initial" });
      try {
        const me = await load(api);
        controller.signal.throwIfAborted();
        setScope({ phase: "verified", me, api });
      } catch {
        if (controller.signal.aborted) return;
        retire();
        if (change) setScope({ phase: "unconfirmed", change });
        else throw new Error("Could not verify your session. Sign in again.");
      }
    },
    [retire],
  );

  const enter = useCallback(() => {
    // Sign-in already verified the cookie. Reloads and deep links have not.
    if (!active.current) void verify(openSession).catch(() => location.replace("/login"));
    return logout;
  }, [verify, logout]);

  const me = scope.phase === "verified" ? scope.me : null;
  const change = "change" in scope ? scope.change : null;
  const subject = me?.subject ?? change?.previous.subject;
  const expiresAt = me?.token.expiresAt ?? change?.previous.expiresAt;
  useEffect(() => {
    if (!subject || !window.Keyname?.onAuthChange) return;
    return window.Keyname.onAuthChange(({ authenticated, record }) => {
      if (authenticated && record?.subject === subject) return;
      logout();
      location.replace("/login");
    });
  }, [logout, subject]);
  useEffect(() => {
    if (!expiresAt) return;
    let timer: number;
    function checkExpiry() {
      const remaining = expiresAt! - Date.now();
      if (remaining > 0) timer = window.setTimeout(checkExpiry, Math.min(remaining, 2_147_483_647));
      else {
        logout();
        location.replace("/login");
      }
    }
    checkExpiry();
    return () => window.clearTimeout(timer);
  }, [expiresAt, logout]);

  const value: SessionState = {
    server: account.server,
    org: me?.token.org ?? "",
    me,
    api: scope.phase === "verified" ? scope.api : account,
    phase: scope.phase,
    creating: change?.create ?? false,
    signIn: (accessToken) =>
      verify(async (api) => openSession(api, await api.establishKeynameSession(accessToken))),
    enter,
    changeOrganization(name, create = false) {
      if (!me || name === me.token.org) return;
      const request = { previous: sessionBinding(me), requested: name, create };
      void verify((api) => switchOrganization(api, me, request), request);
    },
    recheck(target) {
      if (scope.phase !== "unconfirmed") return;
      const { previous, requested } = scope.change;
      const expected = target === "previous" ? previous.org : requested;
      // Recovery is read-only, including after an uncertain creation or switch.
      void verify(async (api) => verifiedSession(await api.me(), expected, previous), scope.change);
    },
    async signOut() {
      logout();
      await Promise.allSettled([account.logout(), window.Keyname?.signOut()]);
    },
    logout,
  };
  return (
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
    </QueryClientProvider>
  );
}

export function useSession(): SessionState {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useSession must be used inside SessionProvider");
  return session;
}
