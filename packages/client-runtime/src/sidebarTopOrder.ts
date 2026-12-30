const defaultOrder = ["pinned", "home", "plugins", "dock"] as const;
export type SidebarTopBlock = (typeof defaultOrder)[number];

export function resolveSidebarTopOrder(saved: readonly string[]) {
  const order = [...new Set(saved)];
  for (const [index, id] of defaultOrder.entries()) {
    if (order.includes(id)) continue;
    const previous = defaultOrder[index - 1];
    order.splice(previous === undefined ? 0 : order.indexOf(previous) + 1, 0, id);
  }
  return order;
}

export function isSidebarTopBlock(id: string): id is SidebarTopBlock {
  return defaultOrder.some((block) => block === id);
}

// Only replace visible slots. Hidden plugins and ids from a newer client keep their positions.
export function storeSidebarTopOrder(order: readonly string[], moved: readonly SidebarTopBlock[]) {
  const visible = new Set<string>(moved);
  let index = 0;
  const next = order.map((id) => (visible.has(id) ? moved[index++]! : id));
  return next.length === defaultOrder.length && next.every((id, i) => id === defaultOrder[i])
    ? []
    : next;
}
