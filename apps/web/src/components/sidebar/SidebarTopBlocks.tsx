import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  pointerWithin,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  isSidebarTopBlock,
  resolveSidebarTopOrder,
  storeSidebarTopOrder,
  type SidebarTopBlock,
} from "@t3tools/client-runtime/sidebar-top-order";
import { msg, useGT, useMessages } from "gt-react";
import type { ReactNode, SyntheticEvent } from "react";

import { botsMessages } from "../../bots/messages";
import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";

const longPress = { activationConstraint: { delay: 350, tolerance: 7 } };

function canPickUp(event: SyntheticEvent<HTMLDivElement>) {
  const target = event.target;
  return (
    target instanceof Element &&
    event.currentTarget.contains(target) &&
    !target.closest(
      "[aria-haspopup], [data-plugin-unpin], [data-pending-run], [data-bot-roster-trigger], [data-bot-running-overflow], button[data-bot-avatar-3d], input, a, [contenteditable]",
    )
  );
}

export function SidebarTopBlocks({
  blocks,
}: {
  readonly blocks: Readonly<Record<SidebarTopBlock, ReactNode>>;
}) {
  const gt = useGT();
  const m = useMessages();
  const names = {
    pinned: gt`Pinned Bots`,
    home: m(botsMessages.homeDesk),
    plugins: m(msg("Plugins")),
    dock: m(botsMessages.dockAriaLabel),
  };
  const name = (id: string | number) =>
    typeof id === "string" && isSidebarTopBlock(id) ? names[id] : String(id);
  const order = resolveSidebarTopOrder(useClientSettings((settings) => settings.sidebarTopOrder));
  const visible = order.filter(isSidebarTopBlock).filter((id) => blocks[id] != null);
  const sensors = useSensors(
    useSensor(PointerSensor, longPress),
    useSensor(TouchSensor, longPress),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const drop = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const from = visible.findIndex((id) => id === active.id);
    const to = visible.findIndex((id) => id === over.id);
    if (from < 0 || to < 0) return;
    updateClientSettings({
      sidebarTopOrder: storeSidebarTopOrder(order, arrayMove(visible, from, to)),
    });
  };

  return (
    <DndContext
      sensors={sensors}
      modifiers={[restrictToVerticalAxis, restrictToParentElement]}
      collisionDetection={(args) =>
        args.pointerCoordinates ? pointerWithin(args) : closestCenter(args)
      }
      onDragEnd={drop}
      accessibility={{
        screenReaderInstructions: {
          draggable: gt`To pick up a block, press Space or Enter. Use the arrow keys to move it, Space or Enter to drop it, and Escape to cancel.`,
        },
        announcements: {
          onDragStart: ({ active }) => gt`Picked up ${{ item: name(active.id) }}.`,
          onDragOver: ({ active, over }) =>
            !over
              ? undefined
              : over.id === active.id
                ? gt`${{ item: name(active.id) }} is back in its place.`
                : gt`${{ item: name(active.id) }} is over ${{ target: name(over.id) }}.`,
          onDragMove: () => undefined,
          onDragEnd: ({ active, over }) =>
            !over || over.id === active.id
              ? gt`Put ${{ item: name(active.id) }} back.`
              : gt`Dropped ${{ item: name(active.id) }} at ${{ target: name(over.id) }}.`,
          onDragCancel: ({ active }) => gt`Put ${{ item: name(active.id) }} back.`,
        },
      }}
    >
      <SortableContext items={visible} strategy={verticalListSortingStrategy}>
        <div className="relative z-0 max-h-[50dvh] overflow-x-clip overflow-y-auto">
          {visible.map((id) => (
            <SortableBlock key={id} id={id} label={names[id]} movable={visible.length > 1}>
              {blocks[id]}
            </SortableBlock>
          ))}
        </div>
      </SortableContext>
    </DndContext>
  );
}

function SortableBlock({
  id,
  label,
  movable,
  children,
}: {
  readonly id: SidebarTopBlock;
  readonly label: string;
  readonly movable: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled: !movable,
    attributes: { role: "group" },
  });
  return (
    <div
      ref={setNodeRef}
      data-sidebar-top-block={id}
      {...(movable ? attributes : {})}
      aria-keyshortcuts={movable ? "Space Enter" : undefined}
      aria-label={movable ? gt`Move ${{ name: label }}` : undefined}
      onPointerDown={(event) => {
        if (event.pointerType !== "touch" && canPickUp(event)) listeners?.onPointerDown?.(event);
      }}
      onTouchStart={(event) => {
        if (canPickUp(event)) listeners?.onTouchStart?.(event);
      }}
      onKeyDown={(event) => {
        if (event.target === event.currentTarget) listeners?.onKeyDown?.(event);
      }}
      onContextMenuCapture={(event) => {
        if (!isDragging) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      className={cn(
        "relative flow-root min-w-0 rounded-lg outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        isDragging && "z-10 cursor-grabbing bg-sidebar shadow-sm ring-1 ring-inset ring-ring/60",
      )}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      {children}
    </div>
  );
}
