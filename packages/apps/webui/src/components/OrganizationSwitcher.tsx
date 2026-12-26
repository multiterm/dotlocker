import { isValidOrgName } from "@dotlocker/shared";
import { cn } from "@dotlocker/ui";
import { useId, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { useSession } from "~webui/lib/session";
import { Dialog } from "./Dialog";

function organizationMark(name: string) {
  return name
    .split("-")
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

interface SwitcherProps {
  collapsed: boolean;
  trigger: RefObject<HTMLButtonElement | null>;
}

export function OrganizationSwitcher({ collapsed, trigger }: SwitcherProps) {
  const { me, org, changeOrganization } = useSession();
  const listId = useId();
  const [open, setOpen] = useState(false);
  if (!me) return null;

  function cancel() {
    setOpen(false);
    trigger.current?.focus();
  }

  function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key === "Escape" || (event.key === "Tab" && event.shiftKey)) {
      event.preventDefault();
      cancel();
      return;
    }
    // Focus is only a preview. Native button activation commits the choice;
    // forward Tab skips the options and blur dismisses the list.
    const options = event.currentTarget.parentElement!.children;
    const last = options.length - 1;
    const positions: Record<string, number> = {
      ArrowDown: Math.min(index + 1, last),
      ArrowUp: Math.max(index - 1, 0),
      Home: 0,
      End: last,
    };
    const next = positions[event.key];
    if (next !== undefined) {
      event.preventDefault();
      (options[next] as HTMLButtonElement).focus();
    }
  }

  return (
    <div className="grid min-w-0 gap-2">
      <div
        className="relative min-w-0"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
        }}
      >
        <button
          ref={trigger}
          type="button"
          aria-label={`Organization: ${org}`}
          title={org}
          aria-haspopup="listbox"
          aria-controls={open ? listId : undefined}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setOpen(true);
            }
          }}
          className={cn(
            "flex h-11 w-full items-center gap-2 rounded-[var(--pl-radius-xs)] border border-[var(--pl-line)] bg-[var(--pl-surface)] px-2.5 text-left text-[var(--pl-text)] hover:bg-[var(--pl-surface-2)]",
            collapsed && "lg:justify-center lg:px-0",
          )}
        >
          <span
            aria-hidden
            className="grid h-7 w-7 shrink-0 place-items-center rounded-[var(--pl-radius-xs)] bg-[var(--pl-primary)] text-[10px] font-bold text-[var(--pl-bg)]"
          >
            {organizationMark(org)}
          </span>
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-xs font-semibold",
              collapsed && "lg:sr-only",
            )}
          >
            {org}
          </span>
          <span aria-hidden className={cn("text-[var(--pl-muted)]", collapsed && "lg:hidden")}>
            ⌄
          </span>
        </button>
        {open && (
          <div
            id={listId}
            role="listbox"
            aria-label="Organization"
            className="pl-popover-enter absolute left-0 top-12 z-50 grid max-h-[min(50dvh,22rem)] w-full min-w-48 gap-1 overflow-y-auto rounded-[var(--pl-radius-sm)] border border-[var(--pl-line)] bg-[var(--pl-elevated)] p-1.5 shadow-[var(--pl-shadow-hard)]"
          >
            {me.orgs.map((name, index) => (
              <button
                key={name}
                type="button"
                role="option"
                aria-selected={name === org}
                autoFocus={name === org}
                tabIndex={-1}
                onKeyDown={(event) => move(event, index)}
                onClick={() => {
                  cancel();
                  if (name !== org) changeOrganization(name);
                }}
                className="flex min-h-11 scroll-my-1.5 items-center justify-between gap-2 rounded-[var(--pl-radius-xs)] px-2 py-2 text-left text-xs font-semibold text-[var(--pl-text)] hover:bg-[var(--pl-surface)] aria-selected:bg-[var(--pl-surface-2)]"
              >
                <span className="break-all">{name}</span>
                {name === org && <span aria-hidden>✓</span>}
              </button>
            ))}
          </div>
        )}
      </div>
      {!me.authority && <StandaloneCreation collapsed={collapsed} />}
    </div>
  );
}

function StandaloneCreation({ collapsed }: { collapsed: boolean }) {
  const { me, changeOrganization } = useSession();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const close = () => setOpen(false);
  return (
    <>
      <button
        type="button"
        title="Add new organization"
        aria-haspopup="dialog"
        className="flex min-h-10 items-center justify-center gap-2 rounded-[var(--pl-radius-xs)] border border-dashed border-[var(--pl-line-strong)] text-xs font-semibold text-[var(--pl-muted)] hover:bg-[var(--pl-surface)]"
        onClick={() => {
          setError("");
          setOpen(true);
        }}
      >
        <span aria-hidden>+</span>
        <span className={cn(collapsed && "lg:sr-only")}>Add new organization</span>
      </button>
      {open && (
        <Dialog title="Add organization" initialFocusRef={field} onClose={close}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const name = field.current!.value.trim().toLowerCase();
              const listed = me?.orgs.includes(name);
              if (listed || !isValidOrgName(name)) {
                setError(
                  listed
                    ? "This organization is already available. Choose it from the list."
                    : "Use 2–63 letters, numbers or hyphens, starting with a letter.",
                );
                field.current?.focus();
                return;
              }
              changeOrganization(name, true);
            }}
          >
            <p className="mt-0 text-sm text-[var(--pl-muted)]">
              Create a local organization. You will become its administrator.
            </p>
            <label htmlFor="new-organization-name">Organization name</label>
            <input
              id="new-organization-name"
              ref={field}
              required
              autoComplete="off"
              aria-invalid={!!error}
              aria-describedby={error ? "org-error" : undefined}
              onChange={() => setError("")}
            />
            {error && (
              <p id="org-error" role="alert">
                {error}
              </p>
            )}
            <div className="actions justify-end border-t border-[var(--pl-line)] pt-4">
              <button type="button" className="secondary" onClick={close}>
                Cancel
              </button>
              <button type="submit">Create organization</button>
            </div>
          </form>
        </Dialog>
      )}
    </>
  );
}
