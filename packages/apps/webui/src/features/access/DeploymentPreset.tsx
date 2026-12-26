import { useQuery } from "@tanstack/react-query";
import {
  clientNamePattern,
  integrationSetup,
  readOnlyDeployment,
  runtimePrefix,
  type Integration,
  type RuntimeScope,
} from "@dotlocker/shared";
import { Dialog } from "~webui/components/Dialog";
import { runtimeKey } from "~webui/lib/runtime-queries";
import { useSession } from "~webui/lib/session";
import { RuntimePicker } from "./RuntimePicker";

export function DeploymentPreset({
  integration,
  onClose,
}: {
  integration?: Integration;
  onClose(): void;
}) {
  return (
    <Dialog
      title={integration === "mcp" ? "Read-only MCP access" : "Read-only deployment"}
      onClose={onClose}
    >
      <p>Review permissions for one runtime. This does not issue a key, grant access or deploy.</p>
      <RuntimePicker
        label="Authorized runtime"
        detail={({ scope }) => <Permissions scope={scope} integration={integration} />}
      />
      <div className="actions justify-end">
        <button onClick={onClose}>Done</button>
      </div>
    </Dialog>
  );
}

function Permissions({ scope, integration }: { scope: RuntimeScope; integration?: Integration }) {
  const { api, me } = useSession();
  const prefix = runtimePrefix(scope);
  const head = useQuery({
    queryKey: [...runtimeKey(scope.org), "deployment-preset", me?.token.id, prefix],
    queryFn: ({ signal }) => api.runtimeHead(scope, signal),
    gcTime: 0,
  });
  if (head.isError)
    return <p role="alert">Could not verify published history. Check runtime access.</p>;
  if (head.isPending || head.isFetching) return <p role="status">Checking the published head…</p>;
  if (!clientNamePattern.test(scope.repo) || !clientNamePattern.test(scope.runtime))
    return <p role="alert">This legacy namespace cannot be selected with the workspace CLI.</p>;
  const version = head.data?.files.length ? head.data.hash : null;
  if (!version && integration !== "mcp")
    return <p role="status">No nonempty published snapshot is available.</p>;
  const plan = integration
    ? integrationSetup(scope, integration, version, head.data?.files)
    : readOnlyDeployment(scope, version!);
  return (
    <>
      <h3>Required permissions</h3>
      <p>Request a dedicated, expiring Dotlocker project key for the mapped project in Tenancy.</p>
      <ul>
        {plan.requiredGrants.map((grant) => (
          <li key={grant}>
            <code>{grant}</code>
          </li>
        ))}
        <li>
          Local policy: <code>{plan.resource.path}</code> · read only
        </li>
      </ul>
      {plan.prepare && (
        <>
          <p>
            The key can read other versions in this runtime. The command pins the reviewed version,
            not the key.
          </p>
          <p>
            Check that the repository config points to this server. Bind{" "}
            <code>DOTLOCKER_TOKEN</code> privately during preparation, never in the application
            process.
          </p>
          <pre className="copybox">{plan.prepare}</pre>
          <p>Keep EnvX decryption keys separate. Verify running-process evidence after startup.</p>
        </>
      )}
      {"integration" in plan && (
        <>
          <h3>Setup preview</h3>
          <p>
            Check the mapped runtime locally, then compare this preview with the repository
            configuration.
          </p>
          <pre className="copybox">{plan.check}</pre>
          {plan.managedLayout === "incompatible" && (
            <p role="alert">
              This snapshot does not match the managed single-file .env layout. Do not use it for
              managed startup.
            </p>
          )}
          <pre className="copybox">{JSON.stringify(plan.preview, null, 2)}</pre>
          {plan.instructions.map((step) => (
            <p key={step}>{step}</p>
          ))}
        </>
      )}
    </>
  );
}
