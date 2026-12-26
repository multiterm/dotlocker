import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button, Table, Text } from "@dotlocker/ui";
import { Dialog } from "~webui/components/Dialog";
import type { WebhookDelivery, WebhookRecord } from "~webui/lib/api";
import { useSession } from "~webui/lib/session";

function responseLabel(item: WebhookDelivery): string {
  if (item.error === "unverified destination") return "Original destination unknown";
  if (
    item.responseStatus &&
    Number.isInteger(item.responseStatus) &&
    item.responseStatus >= 100 &&
    item.responseStatus <= 599
  )
    return `HTTP ${item.responseStatus}`;
  if (item.error === "destination blocked") return "Destination blocked";
  if (item.error === "attempt limit") return "Attempt limit reached";
  return item.error ? "Delivery failed" : "—";
}

export function WebhookDeliveryHistory({ webhook }: { webhook: WebhookRecord }) {
  const { api, me, org } = useSession();
  const [selected, setSelected] = useState<string | null>(null);
  const client = useQueryClient();
  const queryKey = ["deliveries", org, me?.token.id, webhook.id];
  const history = useQuery({
    queryKey,
    queryFn: ({ signal }) => api.webhookDeliveries(webhook.id, signal),
    enabled: !!me && webhook.org === org,
  });
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey }),
      client.invalidateQueries({ queryKey: ["webhooks", org, me?.token.id] }),
    ]);
  };
  const replay = useMutation({
    mutationFn: (id: string) => api.replayWebhook(webhook.id, id),
    onSuccess: async () => {
      setSelected(null);
      await refresh();
    },
  });
  if (!me || webhook.org !== org || org !== me.token.org) return null;
  const canReplay = (item: WebhookDelivery) =>
    webhook.enabled &&
    item.status === "failed" &&
    item.replayable === true &&
    item.webhookId === webhook.id;
  const target =
    history.isSuccess &&
    history.data.deliveries.find((item) => item.id === selected && canReplay(item));
  return (
    <section aria-label={`Deliveries for ${webhook.name}`} className="mt-4 grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Text className="text-sm">Recent deliveries</Text>
        <Button
          variant="secondary"
          size="sm"
          disabled={history.isFetching}
          onClick={() => void refresh()}
        >
          Refresh deliveries
        </Button>
      </div>
      {history.isError ? (
        <p role="alert">Could not load deliveries. Check organization access.</p>
      ) : history.isPending ? (
        <p role="status">Loading deliveries…</p>
      ) : !history.data.deliveries.length ? (
        <p>No matching events yet.</p>
      ) : (
        <div className="overflow-x-auto rounded-[var(--pl-radius-xs)] border border-[var(--pl-line)]">
          <Table
            caption="Delivery attempts"
            className="w-full min-w-[620px] border-collapse text-left text-xs"
          >
            <thead>
              <tr className="border-b border-[var(--pl-line)] bg-[var(--pl-surface)]">
                {["Event", "Status", "Attempts", "Response", "Created", "Action"].map((label) => (
                  <th scope="col" key={label} className="p-3">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {history.data.deliveries.map((item) => (
                <tr key={item.id} className="border-b border-[var(--pl-line)] last:border-0">
                  <td className="p-3 font-mono">{item.event}</td>
                  <td className="p-3">
                    {item.status === "failed"
                      ? "Failed"
                      : item.status === "delivered"
                        ? "Delivered"
                        : "Pending"}
                  </td>
                  <td className="p-3">{item.attempts ?? "—"}</td>
                  <td className="p-3">{responseLabel(item)}</td>
                  <td className="p-3">{new Date(item.createdAt).toLocaleString()}</td>
                  <td className="p-3">
                    {canReplay(item) && (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={!webhook.enabled || replay.isPending}
                        onClick={() => {
                          replay.reset();
                          setSelected(item.id);
                        }}
                      >
                        Replay
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
      {target && (
        <Dialog title="Replay failed delivery?" onClose={() => setSelected(null)}>
          <p>
            The worker will retry the original event for {webhook.name} with the same delivery ID.
            The receiver may already have processed it.
          </p>
          <code className="break-all">{target.id}</code>
          {replay.isError && (
            <p role="alert">
              Replay unavailable. Check access, endpoint settings and delivery status.
            </p>
          )}
          <div className="actions justify-end">
            <Button variant="secondary" onClick={() => setSelected(null)}>
              Cancel
            </Button>
            <Button disabled={replay.isPending} onClick={() => replay.mutate(target.id)}>
              Queue replay
            </Button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
