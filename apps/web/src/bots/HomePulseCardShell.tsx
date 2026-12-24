import type {
  HomePulseTone,
  HomePulseCardDescriptor,
  HomePulseCardActions,
} from "@t3tools/contracts/bots";
import type { PluginHomeWidgetMetric } from "@t3tools/contracts/plugins";
import { useGT } from "gt-react";
import { Button } from "../components/ui/button";
import { cn } from "../lib/utils";
import { ChevronRightIcon, RefreshCwIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "../components/ui/collapsible";

const priority: Record<HomePulseTone, number> = { critical: 0, attention: 1, neutral: 2 };

export interface HomePulseCardItem extends HomePulseCardDescriptor {
  readonly sourceLabel?: string;
  readonly metrics?: ReadonlyArray<PluginHomeWidgetMetric>;
  readonly headerAction?: ReactNode;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly render: (actions: HomePulseCardActions) => ReactNode;
}

export function sortHomePulseCards<T extends HomePulseCardDescriptor>(cards: readonly T[]): T[] {
  return cards.toSorted(
    (a, b) =>
      priority[a.tone] - priority[b.tone] ||
      (a.order ?? 0) - (b.order ?? 0) ||
      a.id.localeCompare(b.id),
  );
}

type PulseDisplay = Omit<HomePulseCardItem, "render">;

function HomePulseCardShell<T extends PulseDisplay>({
  card,
  focused,
  visible,
  leaveFocus,
  renderCard,
  actions,
}: {
  card: T;
  focused: boolean;
  visible: boolean;
  leaveFocus: () => void;
  actions: HomePulseCardActions;
  renderCard: (card: T, actions: HomePulseCardActions) => ReactNode;
}) {
  const [localOpen, setLocalOpen] = useState(
    card.defaultCollapsed === false ||
      (card.defaultCollapsed === undefined && card.tone !== "neutral"),
  );
  const open = focused || (card.open ?? localOpen);
  const metrics = card.metrics?.slice(0, 4);
  if (!visible) return null;
  return (
    <article aria-label={card.title} data-tone={card.tone}>
      <Collapsible
        open={open}
        onOpenChange={(next) => {
          if (focused) leaveFocus();
          (card.onOpenChange ?? setLocalOpen)(next);
        }}
      >
        <header
          className={cn(
            "flex items-center gap-2",
            !open && "rounded-2xl border border-border/70 bg-card px-4",
          )}
        >
          <h3 className="min-w-0 flex-1">
            <CollapsibleTrigger className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 py-3 text-start">
              <ChevronRightIcon
                aria-hidden
                className={cn("size-3.5 text-muted-foreground", open && "rotate-90")}
              />
              <span className="font-semibold">{card.title}</span>
              {open && card.sourceLabel && (
                <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                  {card.sourceLabel}
                </span>
              )}
              <span className="ms-auto text-sm text-muted-foreground">{card.summary}</span>
              {card.badgeCount !== undefined && (
                <span className="text-sm font-medium tabular-nums">{card.badgeCount}</span>
              )}
            </CollapsibleTrigger>
          </h3>
          {card.headerAction}
        </header>
        <CollapsiblePanel animate={false}>
          <div className="overflow-hidden rounded-2xl border border-border/70 bg-card shadow-xs">
            {metrics && metrics.length > 0 && (
              <dl
                className={cn(
                  "grid grid-cols-2 gap-px bg-border/60",
                  metrics.length === 3 && "sm:grid-cols-3",
                  metrics.length === 4 && "sm:grid-cols-4",
                )}
              >
                {metrics.map((metric) => (
                  <div key={metric.label} className="min-w-0 bg-card p-4">
                    <dt className="text-xs text-muted-foreground">{metric.label}</dt>
                    <dd
                      className={cn(
                        "mt-1 wrap-anywhere text-xl font-semibold tabular-nums",
                        metric.tone === "critical" && "text-destructive",
                        metric.tone === "attention" && "text-warning-foreground",
                      )}
                    >
                      {metric.value}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
            <div className="p-4 [&_details]:border-t [&_details]:border-border/70 [&_summary]:cursor-pointer [&_summary]:py-2 [&_summary]:text-sm [&_summary]:text-muted-foreground">
              {open && renderCard(card, actions)}
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </article>
  );
}

export function HomePulseContainer<T extends PulseDisplay>({
  cards,
  actions,
  renderCard,
  refreshing = false,
  refreshAll,
}: {
  cards: readonly T[];
  actions: HomePulseCardActions;
  renderCard: (card: T, actions: HomePulseCardActions) => ReactNode;
  refreshing?: boolean;
  refreshAll?: () => void | Promise<void>;
}) {
  const gt = useGT();
  const [selected, setSelected] = useState<string | null>(null);
  const ordered = sortHomePulseCards(cards);
  const focused = ordered.find((card) => card.id === selected);
  return (
    <section
      data-home-zone="pulse"
      aria-label={gt`Pulse`}
      className="grid gap-3 border-t border-border/70 pt-5"
    >
      <header className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{gt`Pulse`}</h2>
        {refreshAll && (
          <Button
            variant="outline"
            size="sm-pill"
            disabled={refreshing}
            aria-busy={refreshing}
            onClick={() => void refreshAll()}
          >
            <RefreshCwIcon aria-hidden />
            {gt`Refresh`}
          </Button>
        )}
      </header>
      <div role="group" aria-label={gt`Filter cards`} className="flex flex-wrap items-center gap-1">
        <Button
          variant={!focused ? "secondary" : "ghost-muted"}
          size="sm-pill"
          aria-pressed={!focused}
          onClick={() => setSelected(null)}
        >{gt`All`}</Button>
        {ordered.map((card) => (
          <Button
            key={card.id}
            variant={focused === card ? "secondary" : "ghost-muted"}
            size="sm-pill"
            aria-pressed={focused === card}
            onClick={() => setSelected(card.id)}
          >
            {card.tone !== "neutral" && (
              <span
                aria-hidden
                className={cn(
                  "size-1.5 rounded-full",
                  card.tone === "critical" ? "bg-destructive" : "bg-warning",
                )}
              />
            )}
            {card.title}
            {card.tone !== "neutral" && card.badgeCount !== undefined && (
              <span className="tabular-nums">{card.badgeCount}</span>
            )}
          </Button>
        ))}
      </div>
      {ordered.map((card) => (
        <HomePulseCardShell
          key={card.open === undefined ? `${card.id}:${card.tone}` : card.id}
          card={card}
          visible={!focused || focused === card}
          focused={focused === card}
          leaveFocus={() => setSelected(null)}
          renderCard={renderCard}
          actions={actions}
        />
      ))}
    </section>
  );
}
