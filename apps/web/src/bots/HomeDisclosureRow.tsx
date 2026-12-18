import { ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../components/ui/collapsible";
import { cn } from "../lib/utils";

export function HomeDisclosureRow({
  open,
  onOpenChange,
  indicatorClassName,
  header,
  actions,
  children,
  hidden,
  ariaLabel,
  tone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  indicatorClassName: string;
  header: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  hidden?: boolean;
  ariaLabel?: string;
  tone?: string;
}) {
  return (
    <article
      hidden={hidden}
      aria-label={ariaLabel}
      data-tone={tone}
      className="border-b border-border/70 last:border-b-0"
    >
      <Collapsible open={open} onOpenChange={onOpenChange}>
        <div className="flex items-center gap-2.5 px-3.5 py-2.5 transition-colors hover:bg-accent/40">
          <CollapsibleTrigger className="flex min-w-0 flex-1 items-center gap-2.5 rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            <span
              aria-hidden
              className={cn("size-1.5 shrink-0 rounded-full", indicatorClassName)}
            />
            <span className="flex min-w-0 flex-1 items-baseline gap-2">{header}</span>
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform",
                open && "rotate-90",
              )}
            />
          </CollapsibleTrigger>
          {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
        </div>
        <CollapsiblePanel animate={false}>{children}</CollapsiblePanel>
      </Collapsible>
    </article>
  );
}
