import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { integrations, type Integration } from "@dotlocker/shared";
import { Badge, Button, Card, Text } from "@dotlocker/ui";
import { DeploymentPreset } from "~webui/features/access/DeploymentPreset";
import { useSession } from "~webui/lib/session";

const catalog: Record<Integration, [string, string]> = {
  sandblocks: [
    "Sandblocks",
    "Map one runtime and pin a reviewed snapshot during preparation. Preparing a file does not promote a route.",
  ],
  envx: [
    "EnvX",
    "Load only the selected encrypted .env. Validate required names locally with a separate decryption key.",
  ],
  rune: [
    "Rune",
    "Keep preparation out of shared caches. Start without retrieval credentials, then verify what the process loaded.",
  ],
  "github-actions": [
    "GitHub Actions",
    "Restrict preparation to trusted jobs. Keep runtime files out of build artifacts and caches.",
  ],
  docker: [
    "Docker",
    "Prepare a private volume outside the build context. Never put credentials or runtime files in image layers.",
  ],
  kubernetes: [
    "Kubernetes",
    "Use an init container to prepare a pinned snapshot on a private volume. No operator is installed.",
  ],
  mcp: [
    "MCP",
    "Use dotlocker-mcp over stdio in a trusted workspace for local diagnostics, paths, health, history, diffs and drift. No file contents.",
  ],
};

export function IntegrationCatalog() {
  const { me } = useSession();
  const [selected, select] = useState<Integration | null>(null);
  const scoped = me?.authority === "tenancy";
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {selected && scoped && (
        <DeploymentPreset integration={selected} onClose={() => select(null)} />
      )}
      <Card density="compact" className="flex min-h-56 flex-col items-start gap-3">
        <Badge variant="success">Available</Badge>
        <Text as="h2" variant="title">
          Webhooks
        </Text>
        <Text className="flex-1 text-[var(--pl-muted)]">
          Queue signed events. Delivery requires a separate worker and an approved HTTPS
          destination.
        </Text>
        <Link to="/settings/webhooks">Configure webhooks</Link>
      </Card>
      {integrations.map((id) => {
        const [name, description] = catalog[id];
        return (
          <Card key={id} density="compact" className="flex min-h-56 flex-col items-start gap-3">
            <Badge variant={id === "mcp" ? "success" : "secondary"}>
              {id === "mcp" ? "Available" : "Guide"}
            </Badge>
            <Text as="h2" variant="title">
              {name}
            </Text>
            <Text className="flex-1 text-[var(--pl-muted)]">{description}</Text>
            {scoped ? (
              <Button className="w-full" variant="secondary" onClick={() => select(id)}>
                Review {name} permissions
              </Button>
            ) : (
              <Link to="/repos">Set up a standalone client</Link>
            )}
          </Card>
        );
      })}
      <Card density="compact" className="flex min-h-56 flex-col items-start gap-3">
        <Badge variant="secondary">Planned</Badge>
        <Text as="h2" variant="title">
          Terraform
        </Text>
        <Text className="text-[var(--pl-muted)]">
          Repository and policy management as code is not available.
        </Text>
      </Card>
    </div>
  );
}
