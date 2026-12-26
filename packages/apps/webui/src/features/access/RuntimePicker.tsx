import { useId, useState, type ComponentType } from "react";
import { runtimePrefix, type RuntimeScope } from "@dotlocker/shared";
import { useRuntimeInventory } from "~webui/lib/runtime-queries";
import { useSession } from "~webui/lib/session";

export function RuntimePicker({
  label,
  detail: Detail,
}: {
  label: string;
  detail: ComponentType<{ scope: RuntimeScope }>;
}) {
  const { org } = useSession();
  const id = useId();
  const [selected, setSelected] = useState("");
  const inventory = useRuntimeInventory();
  if (inventory.isError) return <p role="alert">Could not verify runtime access.</p>;
  const choices = inventory.data?.filter((row) => row.org === org) ?? [];
  const scope = choices.find((row) => runtimePrefix(row) === selected);
  return (
    <>
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        disabled={!choices.length}
        value={scope ? selected : ""}
        onChange={(event) => setSelected(event.target.value)}
      >
        <option value="">
          {inventory.isPending
            ? "Checking access…"
            : choices.length
              ? "Choose a runtime"
              : "No readable runtimes"}
        </option>
        {choices.map((row) => (
          <option key={runtimePrefix(row)} value={runtimePrefix(row)}>
            {runtimePrefix(row)}
          </option>
        ))}
      </select>
      {scope && <Detail key={selected} scope={scope} />}
    </>
  );
}
