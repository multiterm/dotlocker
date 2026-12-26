import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  requestHours,
  runtimePrefix,
  type AccessRequest,
  type RuntimeScope,
} from "@dotlocker/shared";
import { runtimeKey } from "~webui/lib/runtime-queries";
import { RuntimePicker } from "./RuntimePicker";
import { useSession } from "~webui/lib/session";

export function RuntimeAccess() {
  return (
    <section className="card">
      <h3>Runtime permissions</h3>
      <RuntimePicker label="Check runtime access" detail={Explanation} />
    </section>
  );
}

function Explanation({ scope }: { scope: RuntimeScope }) {
  const { api, me } = useSession();
  const [hours, setHours] = useState<AccessRequest["hours"]>(1);
  const access = useQuery({
    queryKey: [...runtimeKey(scope.org), "access", me?.token.id, runtimePrefix(scope)],
    queryFn: ({ signal }) => api.runtimeAccess(scope, signal),
    gcTime: 0,
  });
  const request = useMutation({
    mutationFn: () => api.requestAccess(scope, { hours }),
    retry: false,
    gcTime: 0,
  });
  if (access.isError)
    return <p role="alert">Access could not be verified. Check membership and project access.</p>;
  if (access.isPending || access.isFetching) return <p role="status">Checking permissions…</p>;
  const { write } = access.data;
  return (
    <>
      <dl>
        <dt>Read</dt>
        <dd>Allowed by Tenancy and Dotlocker</dd>
        <dt>Write</dt>
        <dd>
          {write === "allowed"
            ? "Allowed by Tenancy and Dotlocker"
            : write === "outside_authority"
              ? "Not verified by Tenancy. Ask the project owner to review your role."
              : "Local write grant required"}
        </dd>
      </dl>
      <p>Individual files and release actions are checked separately.</p>
      {write === "missing_resource_grant" &&
        (request.isSuccess ? (
          <p role="status">
            Requested write access until {new Date(request.data.until).toLocaleString()}. No access
            was granted.
          </p>
        ) : (
          <>
            <p>
              This sends a review notice to the organization’s admin log. An operator must review it
              separately.
            </p>
            <label htmlFor="access-hours">Requested duration</label>
            <select
              id="access-hours"
              value={hours}
              disabled={request.isPending}
              onChange={(event) =>
                setHours(requestHours.find((value) => value === Number(event.target.value)) ?? 1)
              }
            >
              {requestHours.map((value) => (
                <option key={value} value={value}>
                  {value} {value === 1 ? "hour" : "hours"}
                </option>
              ))}
            </select>
            {request.isError && (
              <p role="alert">
                Could not confirm the request. Check with the operator before retrying.
              </p>
            )}
            <button
              disabled={request.isPending || request.isError}
              onClick={() => request.mutate()}
            >
              Request temporary write access
            </button>
          </>
        ))}
    </>
  );
}
