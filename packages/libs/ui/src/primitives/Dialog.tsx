import {
  useId,
  useLayoutEffect,
  useRef,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { cn } from "../utils/cn";

export interface DialogProps {
  title: string;
  children: ReactNode;
  className?: string;
  initialFocusRef?: RefObject<HTMLElement | null>;
  busy?: boolean;
  onClose(): void;
}

// Native modal isolation applies to the whole document, including other portals.
// Explicitly wrap Tab as some browsers otherwise move focus into browser chrome.
function wrapTab(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Tab" || event.defaultPrevented) return;
  const stops = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>(
      "button, input, select, textarea, a[href], [tabindex]",
    ),
  ).filter(
    (node) =>
      node.tabIndex >= 0 &&
      !node.matches(":disabled") &&
      !node.closest("[inert]") &&
      node.getClientRects().length > 0,
  );
  const first = stops[0],
    last = stops.at(-1);
  if (!first || !last) return;
  if (event.shiftKey ? document.activeElement === first : document.activeElement === last) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

export function Dialog({
  title,
  children,
  onClose,
  className,
  initialFocusRef,
  busy,
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    // React's autoFocus runs before a newly mounted native dialog is open.
    const target = initialFocusRef?.current;
    if (target && dialog.contains(target)) target.focus();
    return () => dialog.close();
  }, [initialFocusRef]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      aria-busy={busy}
      className={cn("pl-dialog", className)}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onKeyDown={wrapTab}
      onMouseDown={(event) => {
        if (busy || event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < rect.left ||
          event.clientX > rect.right ||
          event.clientY < rect.top ||
          event.clientY > rect.bottom
        )
          onClose();
      }}
    >
      <header className="pl-dialog-header">
        <h3 id={id}>{title}</h3>
        <button type="button" className="secondary inline" disabled={busy} onClick={onClose}>
          Close
        </button>
      </header>
      {children}
    </dialog>
  );
}
