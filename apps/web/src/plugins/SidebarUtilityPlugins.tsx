import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { BlocksIcon, MoreHorizontalIcon, PaletteIcon, PinIcon } from "lucide-react";
import { lazy, Suspense, type RefObject, useEffect, useState } from "react";

import { Button } from "../components/ui/button";
import { Menu, MenuItem, MenuPopup } from "../components/ui/menu";
import { Popover, PopoverPopup, PopoverTrigger } from "../components/ui/popover";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../components/ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import {
  isPluginSidebarPinned,
  usePluginSidebarPinOverrides,
} from "../hooks/usePluginSidebarPinOverrides";
import { observeResize } from "~/lib/observeResize";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { PluginIcon } from "./PluginIcon";
import {
  isPluginUnhealthy,
  pluginSlotProps,
  recordPluginRenderError,
  usePluginHostSnapshot,
} from "./pluginHostStore";

const LazyPluginIconPickerDialog = lazy(() =>
  import("./PluginIconPickerDialog").then((mod) => ({ default: mod.PluginIconPickerDialog })),
);

const UTILITY_ICON_SLOT_WIDTH_PX = 32;
const UTILITY_DIVIDER_WIDTH_PX = 9;

function computeVisibleUtilityPluginCount({
  availableWidth,
  pluginCount,
  slotWidth = UTILITY_ICON_SLOT_WIDTH_PX,
  dividerWidth = UTILITY_DIVIDER_WIDTH_PX,
}: {
  readonly availableWidth: number;
  readonly pluginCount: number;
  readonly slotWidth?: number;
  readonly dividerWidth?: number;
}): number {
  if (pluginCount <= 0) return 0;
  const usableWidth = Math.max(0, availableWidth - dividerWidth);
  const maxSlots = Math.floor(usableWidth / slotWidth);
  if (pluginCount <= maxSlots) return pluginCount;
  return Math.max(0, maxSlots - 1);
}

function measureAvailablePluginWidth(container: HTMLElement): number {
  const containerWidth = container.getBoundingClientRect().width;
  if (containerWidth <= 0) return -1;
  let nonPluginWidth = 0;
  for (const child of Array.from(container.children)) {
    if (child.hasAttribute("data-plugin-utility-item")) continue;
    nonPluginWidth += child.getBoundingClientRect().width;
  }
  return Math.max(0, containerWidth - nonPluginWidth);
}

export function SidebarUtilityPlugins({
  containerRef,
}: {
  readonly containerRef: RefObject<HTMLUListElement | null>;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { plugins } = usePluginHostSnapshot();
  const [pinOverrides, setPinOverrides] = usePluginSidebarPinOverrides();
  const [availableWidth, setAvailableWidth] = useState<number>(-1);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [contextMenuState, setContextMenuState] = useState<{
    readonly pluginId: string;
    readonly title: string;
    readonly anchor: HTMLElement;
  } | null>(null);
  const [editingIconPluginId, setEditingIconPluginId] = useState<string | null>(null);
  const editingPlugin =
    editingIconPluginId === null
      ? undefined
      : plugins.find((plugin) => plugin.pluginId === editingIconPluginId);

  const unpinnedPlugins = plugins.filter(
    (plugin) =>
      plugin.status === "enabled" &&
      !isPluginUnhealthy(plugin) &&
      plugin.slots.includes("sidebar") &&
      !isPluginSidebarPinned(plugin, pinOverrides),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observeResize measures footer container width for Priority+ overflow.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const update = () => {
      const next = measureAvailablePluginWidth(container);
      setAvailableWidth((current) => (Math.abs(current - next) < 1 ? current : next));
    };
    update();
    return observeResize(container, update);
  }, [containerRef]);

  if (unpinnedPlugins.length === 0) return null;

  const visibleCount =
    availableWidth < 0
      ? unpinnedPlugins.length
      : computeVisibleUtilityPluginCount({
          availableWidth,
          pluginCount: unpinnedPlugins.length,
        });
  const inlinePlugins = unpinnedPlugins.slice(0, visibleCount);
  const overflowPlugins = unpinnedPlugins.slice(visibleCount);

  const openPlugin = (pluginId: string) => {
    setOverflowOpen(false);
    setContextMenuState(null);
    if (isMobile) setOpenMobile(false);
    void navigate({
      to: "/plugins/$pluginId",
      params: { pluginId },
    });
  };

  const pinPlugin = (pluginId: string) => {
    setOverflowOpen(false);
    setContextMenuState(null);
    setPinOverrides((current) => ({ ...current, [pluginId]: true }));
  };

  const openContextMenu = (
    plugin: { readonly pluginId: string; readonly title: string },
    anchor: HTMLElement,
  ) => {
    setContextMenuState({
      pluginId: plugin.pluginId,
      title: plugin.title,
      anchor,
    });
  };

  const isPluginActive = (pluginId: string) =>
    pathname === `/plugins/${encodeURIComponent(pluginId)}` || pathname === `/plugins/${pluginId}`;

  return (
    <>
      <li
        aria-hidden
        data-plugin-utility-item="true"
        className="mx-0.5 h-3.5 w-px shrink-0 bg-sidebar-border"
      />
      {inlinePlugins.map((plugin) => {
        const isActive = isPluginActive(plugin.pluginId);
        return (
          <SidebarMenuItem
            key={plugin.pluginId}
            data-plugin-utility-item="true"
            className="group/utility-plugin relative shrink-0"
          >
            <Tooltip>
              <TooltipTrigger
                render={
                  <SidebarMenuButton
                    data-plugin-sidebar-entry={plugin.pluginId}
                    aria-label={gt`Open plugin ${{ title: plugin.title }}`}
                    aria-current={isActive ? "page" : undefined}
                    aria-keyshortcuts="Shift+F10 ContextMenu"
                    isActive={isActive}
                    size="icon"
                    onClick={() => openPlugin(plugin.pluginId)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      openContextMenu(plugin, event.currentTarget);
                    }}
                    onKeyDown={(event) => {
                      const isContextMenuKey =
                        event.key === "ContextMenu" ||
                        (event.shiftKey &&
                          event.key === "F10" &&
                          !event.altKey &&
                          !event.ctrlKey &&
                          !event.metaKey);
                      if (!isContextMenuKey) return;
                      event.preventDefault();
                      openContextMenu(plugin, event.currentTarget);
                    }}
                  >
                    <PluginIcon
                      {...(plugin.icon === undefined ? {} : { icon: plugin.icon })}
                      pluginId={plugin.pluginId}
                      title={plugin.title}
                      className="size-4 shrink-0"
                      trigger="parent"
                    />
                  </SidebarMenuButton>
                }
              />
              <TooltipPopup side="top">{plugin.title}</TooltipPopup>
            </Tooltip>
            <div className="pointer-events-none absolute -top-3 -right-3 z-10 opacity-0 transition-opacity group-hover/utility-plugin:pointer-events-auto group-hover/utility-plugin:opacity-100 group-focus-within/utility-plugin:pointer-events-auto group-focus-within/utility-plugin:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100">
              <Button
                type="button"
                variant="outline"
                size="icon-tiny"
                data-plugin-pin={plugin.pluginId}
                aria-label={gt`Pin plugin ${{ title: plugin.title }}`}
                onClick={() => pinPlugin(plugin.pluginId)}
              >
                <PinIcon aria-hidden />
              </Button>
            </div>
          </SidebarMenuItem>
        );
      })}
      {overflowPlugins.length > 0 ? (
        <SidebarMenuItem data-plugin-utility-item="true" className="shrink-0">
          <Popover open={overflowOpen} onOpenChange={setOverflowOpen}>
            <PopoverTrigger
              render={
                <SidebarMenuButton
                  data-plugin-utility-overflow="true"
                  aria-label={gt`More plugins (${{ count: overflowPlugins.length }})`}
                  isActive={overflowPlugins.some((plugin) => isPluginActive(plugin.pluginId))}
                  size="icon"
                >
                  {inlinePlugins.length === 0 ? (
                    <BlocksIcon aria-hidden className="size-4 shrink-0" />
                  ) : (
                    <MoreHorizontalIcon aria-hidden className="size-4 shrink-0" />
                  )}
                </SidebarMenuButton>
              }
            />
            <PopoverPopup
              side="top"
              align="start"
              width="sm"
              padding="compact"
              data-plugin-utility-popover="true"
            >
              <div className="flex flex-col gap-1">
                <div className="px-1.5 pb-1 text-xs font-medium text-muted-foreground">
                  <T>Plugins</T>
                </div>
                {overflowPlugins.map((plugin) => {
                  const isActive = isPluginActive(plugin.pluginId);
                  const SidebarSlot = plugin.module?.slots?.sidebar;
                  return (
                    <div
                      key={plugin.pluginId}
                      className="flex items-center gap-1 rounded-md hover:bg-accent/50"
                    >
                      <button
                        type="button"
                        data-plugin-sidebar-entry={plugin.pluginId}
                        aria-label={gt`Open plugin ${{ title: plugin.title }}`}
                        aria-current={isActive ? "page" : undefined}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                        onClick={() => openPlugin(plugin.pluginId)}
                      >
                        <PluginIcon
                          {...(plugin.icon === undefined ? {} : { icon: plugin.icon })}
                          pluginId={plugin.pluginId}
                          title={plugin.title}
                          className="size-4 shrink-0 text-muted-foreground"
                          trigger="parent"
                        />
                        <span className="min-w-0 flex-1 truncate">{plugin.title}</span>
                        {SidebarSlot !== undefined ? (
                          <PluginErrorBoundary
                            pluginId={plugin.pluginId}
                            slot="sidebar"
                            fallback={null}
                            onError={(error) => recordPluginRenderError(plugin, error)}
                          >
                            <SidebarSlot {...pluginSlotProps(plugin)} />
                          </PluginErrorBoundary>
                        ) : null}
                      </button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-tiny"
                        data-plugin-pin={plugin.pluginId}
                        aria-label={gt`Pin plugin ${{ title: plugin.title }}`}
                        className="mr-1 shrink-0"
                        onClick={() => pinPlugin(plugin.pluginId)}
                      >
                        <PinIcon className="size-3" />
                      </Button>
                    </div>
                  );
                })}
              </div>
            </PopoverPopup>
          </Popover>
        </SidebarMenuItem>
      ) : null}
      {contextMenuState !== null ? (
        <Menu
          open
          onOpenChange={(open, eventDetails) => {
            if (!open) {
              const anchor = contextMenuState.anchor;
              setContextMenuState(null);
              if (eventDetails.reason === "escape-key" && anchor.isConnected) {
                anchor.focus();
              }
            }
          }}
        >
          <MenuPopup
            side="top"
            align="start"
            anchor={contextMenuState.anchor}
            finalFocus={() =>
              contextMenuState.anchor.isConnected ? contextMenuState.anchor : false
            }
          >
            <MenuItem
              ref={(node) => {
                if (node === null) return;
                queueMicrotask(() => {
                  if (node.isConnected) node.focus();
                });
              }}
              data-plugin-context-pin={contextMenuState.pluginId}
              onClick={() => pinPlugin(contextMenuState.pluginId)}
            >
              <PinIcon className="size-3.5" />
              <T>Pin to top</T>
            </MenuItem>
            <MenuItem
              data-plugin-context-icon={contextMenuState.pluginId}
              onClick={() => {
                setEditingIconPluginId(contextMenuState.pluginId);
                setContextMenuState(null);
              }}
            >
              <PaletteIcon className="size-3.5" />
              <T>Change icon</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      ) : null}
      {editingPlugin !== undefined ? (
        <Suspense fallback={null}>
          <LazyPluginIconPickerDialog
            plugin={editingPlugin}
            onClose={() => setEditingIconPluginId(null)}
          />
        </Suspense>
      ) : null}
    </>
  );
}
