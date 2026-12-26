import { Dialog as Modal, type DialogProps } from "@dotlocker/ui";
import { createPortal } from "react-dom";

// Keep dashboard form styles and prevent nested forms in the parent DOM.
export function Dialog(props: Omit<DialogProps, "className">) {
  return createPortal(<Modal {...props} className="modal" />, document.body);
}
