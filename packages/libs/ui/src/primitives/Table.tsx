import type { ComponentPropsWithoutRef } from "react";
import { cn } from "../utils/cn";

export interface TableProps extends ComponentPropsWithoutRef<"table"> {
  caption: string;
  showCaption?: boolean;
}

/** Keep native table semantics and provide a distinct accessible name even
 * when the surrounding page heading already labels the table visually. */
export function Table({ caption, showCaption = false, className, children, ...props }: TableProps) {
  return (
    <table className={cn("pl-table", className)} {...props}>
      <caption className={showCaption ? undefined : "sr-only"}>{caption}</caption>
      {children}
    </table>
  );
}
