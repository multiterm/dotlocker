import { createRoute } from "@tanstack/react-router";
import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge, Button, Card, Input, Label, Separator, Text } from "@dotlocker/ui";
import { SettingsLayoutRoute } from "./settings-layout";
import { Dialog } from "~webui/components/Dialog";
import { useSession } from "~webui/lib/session";
import { WebhookDeliveryHistory } from "~webui/features/settings/WebhookDeliveryHistory";

export const WebhooksRoute = createRoute({
  getParentRoute: () => SettingsLayoutRoute,
  path: "/settings/webhooks",
  component: WebhooksPage,
});

const eventOptions = [
  ["*", "All dot.locker events"],
  ["version", "Runtime versions"],
  ["put", "File uploads"],
  ["delete", "File deletions"],
  ["deny", "Policy denials"],
  ["warning", "Source warnings"],
  ["access_request", "Temporary access requests"],
  ["token", "API-key lifecycle"],
  ["grant", "Access grants"],
] as const;

function WebhooksPage() {
  const { api, org, me } = useSession();
  const client = useQueryClient();
  const queryKey = ["webhooks", org, me?.token.id];
  const endpoints = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.webhooks(signal),
    enabled: !!me && org === me.token.org,
  });
  const webhooks = endpoints.isError
    ? []
    : (endpoints.data?.webhooks.filter((item) => item.org === org) ?? []);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<string[]>(["version"]);
  const [secret, setSecret] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const change = useMutation({
    mutationFn: async ({ id, enabled }: { id: string; enabled?: boolean }) => {
      if (enabled === undefined) await api.deleteWebhook(id);
      else await api.updateWebhook(id, { enabled });
    },
    onSuccess: async (_, { id }) => {
      await Promise.all([
        client.invalidateQueries({ queryKey }),
        client.invalidateQueries({ queryKey: ["deliveries", org, me?.token.id, id] }),
      ]);
    },
  });

  const create = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      // Do not put the one-time signing secret in the query or mutation cache.
      const result = await api.createWebhook({ name, url, events });
      if (result.webhook.org !== org) throw new Error("Organization changed");
      setSecret(result.secret);
      setName("");
      setUrl("");
      setEvents(["version"]);
      await client.invalidateQueries({ queryKey });
    } catch {
      setError(
        "Could not create webhook. Check administrator access and use a valid HTTPS endpoint.",
      );
    } finally {
      setBusy(false);
    }
  };

  const toggleEvent = (event: string) => {
    setEvents((current) =>
      current.includes(event) ? current.filter((item) => item !== event) : [...current, event],
    );
  };

  return (
    <div className="grid gap-5">
      <Card>
        <Text as="h2" variant="title">
          Add endpoint
        </Text>
        <Text className="mt-1 max-w-2xl text-[var(--pl-muted)]">
          Use an HTTPS URL without credentials, a query, or a fragment. The delivery worker signs
          each event with HMAC-SHA256 and sends only to destinations approved by an operator.
        </Text>
        <Separator className="my-5" />
        <form onSubmit={(event) => void create(event)} className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="webhook-name">Name</Label>
              <Input
                id="webhook-name"
                required
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Deployment automation"
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="webhook-url">Endpoint URL</Label>
              <Input
                id="webhook-url"
                type="url"
                required
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://example.com/hooks/dotlocker"
              />
            </div>
          </div>
          <fieldset className="grid gap-2">
            <legend className="mb-2 text-sm font-semibold">Events</legend>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {eventOptions.map(([value, label]) => (
                <label
                  key={value}
                  className="flex items-center gap-2 rounded-[var(--pl-radius-xs)] border border-[var(--pl-line)] bg-[var(--pl-surface)] p-3 text-sm"
                >
                  <input
                    type="checkbox"
                    checked={events.includes(value)}
                    onChange={() => toggleEvent(value)}
                  />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
          {endpoints.isError && (
            <p role="alert">
              Could not load webhooks. Organization administrator access is required.
            </p>
          )}
          {change.isError && (
            <p role="alert">Could not update the endpoint. Check access and refresh.</p>
          )}
          {error && (
            <p role="alert" className="text-[var(--pl-danger)]">
              {error}
            </p>
          )}
          <div>
            <Button type="submit" disabled={busy || events.length === 0 || !endpoints.isSuccess}>
              {busy ? "Creating…" : "Add webhook"}
            </Button>
          </div>
        </form>
      </Card>

      <div className="grid gap-3">
        {webhooks.map((webhook) => (
          <Card key={webhook.id} density="compact">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <Text className="font-semibold">{webhook.name}</Text>
                  <Badge variant={webhook.enabled ? "success" : "secondary"}>
                    {webhook.enabled ? "Active" : "Paused"}
                  </Badge>
                  {webhook.lastStatus && (
                    <Badge variant={webhook.lastStatus < 300 ? "success" : "destructive"}>
                      HTTP {webhook.lastStatus}
                    </Badge>
                  )}
                </div>
                <Text className="mt-1 break-all font-mono text-xs text-[var(--pl-muted)]">
                  {webhook.url || "Legacy URL hidden. Replace this endpoint before use."}
                </Text>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {webhook.events.map((event) => (
                    <Badge key={event} variant="secondary">
                      {event}
                    </Badge>
                  ))}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  aria-expanded={expanded === webhook.id}
                  onClick={() => setExpanded(expanded === webhook.id ? null : webhook.id)}
                >
                  Deliveries
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={change.isPending}
                  onClick={() => change.mutate({ id: webhook.id, enabled: !webhook.enabled })}
                >
                  {webhook.enabled ? "Pause" : "Enable"}
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={change.isPending}
                  onClick={() => {
                    if (confirm(`Delete ${webhook.name} and its delivery history?`))
                      change.mutate({ id: webhook.id });
                  }}
                >
                  Delete
                </Button>
              </div>
            </div>
            {expanded === webhook.id && <WebhookDeliveryHistory webhook={webhook} />}
          </Card>
        ))}
        {!webhooks.length && endpoints.isSuccess && !error && (
          <Card className="py-12 text-center">
            <Text className="font-semibold">No webhook endpoints yet</Text>
            <Text className="mt-1 text-[var(--pl-muted)]">
              Add an endpoint to automate on dot.locker events.
            </Text>
          </Card>
        )}
      </div>

      {secret && (
        <Dialog title="Save your signing secret" onClose={() => setSecret("")}>
          <div className="rounded-[var(--pl-radius-xs)] border border-[var(--pl-warning)]/40 bg-[var(--pl-warning)]/10 p-3 text-sm">
            This secret is shown once. Store it in your secret manager.
          </div>
          <label htmlFor="webhook-secret">Signing secret</label>
          <textarea
            id="webhook-secret"
            readOnly
            rows={3}
            className="w-full resize-none rounded-[var(--pl-radius-xs)] border border-[var(--pl-line)] bg-[var(--pl-bg)] p-3 font-mono text-xs"
            value={secret}
          />
          <div className="actions justify-end">
            <button
              className="secondary"
              onClick={() => void navigator.clipboard.writeText(secret)}
            >
              Copy
            </button>
            <button onClick={() => setSecret("")}>Done</button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
