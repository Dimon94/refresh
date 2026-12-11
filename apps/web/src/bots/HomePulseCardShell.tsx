import type {
  HomePulseTone,
  HomePulseCardDescriptor,
  HomePulseCardActions,
  PluginHomeWidgetMetric,
} from "@t3tools/contracts";
import { ChevronDownIcon } from "lucide-react";
import type { ReactNode } from "react";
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

function HomePulseCardShell({
  card,
  children,
}: {
  card: HomePulseCardDescriptor;
  children: ReactNode;
}) {
  return (
    <article className="rounded-xl border border-border bg-card" data-tone={card.tone}>
      <Collapsible defaultOpen={!card.defaultCollapsed}>
        <h2>
          <CollapsibleTrigger className="group flex w-full items-center gap-3 p-4 text-start">
            <span className="min-w-0 flex-1">
              <span className="block font-semibold">{card.title}</span>
              <span className="block text-sm font-normal text-muted-foreground">
                {card.summary}
              </span>
            </span>
            {card.badgeCount !== undefined && (
              <span className="rounded-md bg-accent px-2 text-sm tabular-nums">
                {card.badgeCount}
              </span>
            )}
            <ChevronDownIcon aria-hidden className="size-4 group-data-panel-open:rotate-180" />
          </CollapsibleTrigger>
        </h2>
        <CollapsiblePanel animate={false}>
          <div className="border-t border-border p-4">{children}</div>
        </CollapsiblePanel>
      </Collapsible>
    </article>
  );
}

export function HomePulseContainer<T extends HomePulseCardDescriptor>({
  cards,
  actions,
  renderCard,
}: {
  cards: readonly T[];
  actions: HomePulseCardActions;
  renderCard: (card: T, actions: HomePulseCardActions) => ReactNode;
}) {
  return (
    <section data-home-zone="pulse" className="grid gap-3">
      {sortHomePulseCards(cards).map((card) => (
        <HomePulseCardShell key={card.id} card={card}>
          {renderCard(card, actions)}
        </HomePulseCardShell>
      ))}
    </section>
  );
}
