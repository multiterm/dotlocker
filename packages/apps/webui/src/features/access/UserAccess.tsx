import { Table } from "@dotlocker/ui";
import { useForm } from "@tanstack/react-form";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Dialog } from "~webui/components/Dialog";
import { useSession } from "~webui/lib/session";
import { RuntimeAccess } from "./RuntimeAccess";

export function UserAccess() {
  const { me, org } = useSession();
  if (!me || me.token.org !== org) return null;
  if (!me.authority) return <LocalUsers />;
  const grants = me.grants.filter((grant) => grant.org === org);
  return (
    <>
      <section className="card">
        <h3>Your access in {org}</h3>
        <p>
          Dotlocker checks your current application membership, active project and local resource
          policy for each request. Signing in to another application does not transfer access.
        </p>
        <p>
          Ask the organization administrator to review membership and project roles in Tenancy. A
          Dotlocker operator must separately confirm identity and resource bindings.
        </p>
        <div
          role="region"
          aria-label="Session grants"
          tabIndex={0}
          className="overflow-x-auto focus-visible:-outline-offset-2"
        >
          <Table caption="Verified grants for this session" showCaption>
            <thead>
              <tr>
                <th>Scope</th>
                <th>Access</th>
              </tr>
            </thead>
            <tbody>
              {grants.map((grant) => {
                const scope = [org, grant.repo, grant.runtime, "**"].filter(Boolean).join("/");
                return (
                  <tr key={`${scope}:${grant.access}`}>
                    <td>
                      <code>{scope}</code>
                    </td>
                    <td>{grant.access}</td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </div>
        {!grants.length && (
          <p>No full-scope grants are confirmed. Access may be limited to individual resources.</p>
        )}
      </section>
      <RuntimeAccess />
    </>
  );
}

function LocalUsers() {
  const { api, org } = useSession();
  const [open, setOpen] = useState(false);
  const provision = useMutation({
    mutationFn: (email: string) => api.createUser({ org, email }),
    onSuccess: () => setOpen(false),
  });
  const form = useForm({
    defaultValues: { email: "" },
    onSubmit: ({ value }) => provision.mutate(value.email.trim()),
  });
  return (
    <section className="card">
      <h3>User administration</h3>
      <p className="muted">
        Provision a standalone user for local resource grants. This does not create a Keyname
        identity or grant Tenancy access. Standalone accounts are not linked to Keyname by email.
      </p>
      <button
        disabled={provision.isPending}
        onClick={() => {
          provision.reset();
          form.reset();
          setOpen(true);
        }}
      >
        Provision user
      </button>
      {provision.isSuccess && (
        <p role="status">Standalone user provisioned. No grants were added.</p>
      )}
      {open && (
        <Dialog title="Provision local user" onClose={() => setOpen(false)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!provision.isPending) void form.handleSubmit();
            }}
          >
            <form.Field name="email">
              {(field) => (
                <>
                  <label htmlFor="user-email">Email</label>
                  <input
                    id="user-email"
                    type="email"
                    required
                    maxLength={320}
                    value={field.state.value}
                    onChange={(event) => field.handleChange(event.target.value)}
                  />
                </>
              )}
            </form.Field>
            <p className="muted text-sm">
              Verify the email separately. This operation does not issue a sign-in credential.
            </p>
            {provision.isError && (
              <p role="alert">
                Could not provision the user. Check the address and administrator access.
              </p>
            )}
            <button disabled={provision.isPending}>Provision user</button>
          </form>
        </Dialog>
      )}
    </section>
  );
}
