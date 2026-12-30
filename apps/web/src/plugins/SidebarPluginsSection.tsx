import type { ReactNode } from "react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { PinOffIcon } from "lucide-react";

import { Button } from "../components/ui/button";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "../components/ui/sidebar";
import {
  isPluginSidebarPinned,
  usePluginSidebarPinOverrides,
} from "../hooks/usePluginSidebarPinOverrides";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { PluginIcon } from "./PluginIcon";
import { PluginKeepAliveHost } from "./keepAlive";
import {
  isPluginUnhealthy,
  pluginSlotProps,
  useLoadPluginHost,
  recordPluginRenderError,
  usePluginHostSnapshot,
} from "./pluginHostStore";

export function SidebarPluginsSection({
  showHeading = true,
  children,
}: {
  showHeading?: boolean;
  children?: (entries: ReactNode) => ReactNode;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const pathname = useLocation({ select: (location) => location.pathname });
  const { plugins } = usePluginHostSnapshot();
  const [pinOverrides, setPinOverrides] = usePluginSidebarPinOverrides();

  useLoadPluginHost(true);

  const pinnedSidebarPlugins = plugins.filter(
    (plugin) =>
      plugin.status === "enabled" &&
      !isPluginUnhealthy(plugin) &&
      plugin.slots.includes("sidebar") &&
      isPluginSidebarPinned(plugin, pinOverrides),
  );

  const unpinPlugin = (pluginId: string) => {
    setPinOverrides((current) => ({ ...current, [pluginId]: false }));
  };

  const content =
    pinnedSidebarPlugins.length > 0 ? (
      <div data-sidebar-plugins="true" className="mt-2">
        {showHeading ? (
          <h3 className="px-2 pb-1 text-xs font-medium text-sidebar-muted-foreground/80">
            <T>Plugins</T>
          </h3>
        ) : null}
        <SidebarMenu>
          {pinnedSidebarPlugins.map((plugin) => {
            const targetPath = `/plugins/${encodeURIComponent(plugin.pluginId)}`;
            const isActive = pathname === targetPath || pathname === `/plugins/${plugin.pluginId}`;
            const SidebarSlot = plugin.module?.slots?.sidebar;
            return (
              <SidebarMenuItem key={plugin.pluginId} className="group/plugin-row">
                <div className="flex items-center gap-1">
                  <div className="min-w-0 flex-1">
                    <SidebarMenuButton
                      data-plugin-sidebar-entry={plugin.pluginId}
                      aria-label={gt`Open plugin ${{ title: plugin.title }}`}
                      aria-current={isActive ? "page" : undefined}
                      isActive={isActive}
                      onClick={() => {
                        if (isMobile) setOpenMobile(false);
                        void navigate({
                          to: "/plugins/$pluginId",
                          params: { pluginId: plugin.pluginId },
                        });
                      }}
                    >
                      <PluginIcon
                        {...(plugin.icon === undefined ? {} : { icon: plugin.icon })}
                        pluginId={plugin.pluginId}
                        title={plugin.title}
                        className="size-4 shrink-0 text-(--sidebar-icon-color)"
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
                    </SidebarMenuButton>
                  </div>
                  <span className="shrink-0 opacity-0 transition-opacity group-focus-within/plugin-row:opacity-100 group-hover/plugin-row:opacity-100">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-tiny"
                      data-plugin-unpin={plugin.pluginId}
                      aria-label={gt`Unpin plugin ${{ title: plugin.title }}`}
                      onClick={() => unpinPlugin(plugin.pluginId)}
                    >
                      <PinOffIcon className="size-3" />
                    </Button>
                  </span>
                </div>
              </SidebarMenuItem>
            );
          })}
        </SidebarMenu>
      </div>
    ) : null;

  return (
    <>
      <PluginKeepAliveHost />
      {children ? children(content) : content}
    </>
  );
}
