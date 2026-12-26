import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { FileView } from "./api";
import { useSession } from "./session";

// SessionProvider clears the cache on identity and organization changes.
// Only authorized metadata belongs here, not file bytes or credentials.
export const runtimeKey = (org: string) => ["runtimes", org] as const;
export function useFileList(view?: FileView) {
  const { org, api, me } = useSession();
  return useQuery({
    queryKey: [...runtimeKey(org), "files", view ?? "active", me?.token.id],
    enabled: !!me && org === me.token.org,
    gcTime: 0,
    queryFn: ({ signal }) => api.files(org, undefined, undefined, view, signal),
  });
}
export function useRuntimeInventory() {
  const { org, api, me } = useSession();
  return useQuery({
    queryKey: [...runtimeKey(org), "inventory", me?.token.id],
    enabled: !!me && org === me.token.org,
    gcTime: 0,
    queryFn: ({ signal }) => api.inventory(org, signal),
  });
}
export function useRefreshRuntimes() {
  const { org } = useSession();
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: runtimeKey(org) });
}
