import { Link, useNavigate } from "@tanstack/react-router";
import { T, Var } from "gt-react";
import { PowerIcon, PowerOffIcon, PuzzleIcon, RefreshCwIcon, SettingsIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";

import { RecoveryState } from "../components/RecoveryState";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { cn } from "../lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../workspaceTitlebar";
import {
  activatePluginMainKeepAlive,
  isPluginKeepAliveHostMounted,
  parkPluginMainContainer,
  PluginMainSlotContent,
} from "./keepAlive";
import { PluginErrorDetails, PluginSafeModeMessage } from "./PluginErrorDetails";
import { PluginIcon } from "./PluginIcon";
import {
  isPluginUnhealthy,
  performPluginAction,
  reloadPluginsFromSettings,
  useLoadPluginHost,
  usePluginHostSnapshot,
} from "./pluginHostStore";

export function PluginMainPage({ pluginId }: { readonly pluginId: string }) {
  const navigate = useNavigate();
  const hostRef = useRef<HTMLDivElement>(null);
  const { status, plugins, fetchError } = usePluginHostSnapshot();
  const [pendingAction, setPendingAction] = useState<"reload" | "enable" | null>(null);
  const [actionError, setActionError] = useState<{
    readonly pluginId: string;
    readonly message: string;
  } | null>(null);

  useLoadPluginHost();

  const visibleActionError = actionError?.pluginId === pluginId ? actionError.message : null;

  async function handleReload() {
    setPendingAction("reload");
    setActionError(null);
    try {
      await reloadPluginsFromSettings();
    } catch (error) {
      setActionError({
        pluginId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    setPendingAction(null);
  }

  async function handleEnable(targetPluginId: string) {
    setPendingAction("enable");
    setActionError(null);
    try {
      await performPluginAction(targetPluginId, "enable");
    } catch (error) {
      setActionError({
        pluginId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    setPendingAction(null);
  }

  const plugin = plugins.find((entry) => entry.pluginId === pluginId);
  const canRenderKeepAlive =
    plugin !== undefined &&
    plugin.status === "enabled" &&
    plugin.loadState === "loaded" &&
    !isPluginUnhealthy(plugin) &&
    plugin.slots.includes("main");
  const usePortalHost = canRenderKeepAlive && isPluginKeepAliveHostMounted();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the persistent plugin DOM container to this route and parks it on unmount
  useLayoutEffect(() => {
    if (!usePortalHost) return;
    const target = hostRef.current;
    if (target === null) return;
    const container = activatePluginMainKeepAlive(pluginId);
    target.append(container);
    return () => {
      parkPluginMainContainer(pluginId);
    };
  }, [pluginId, usePortalHost]);

  return (
    <SidebarInset className="flex h-dvh min-w-0 flex-col">
      <header
        className={cn(
          "flex h-[var(--workspace-topbar-height)] shrink-0 items-center justify-between gap-3 border-b border-border/60 px-4 [[data-panel-animations=true]_&]:motion-safe:transition-[padding-left] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out",
          COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <PluginIcon
            {...(plugin?.icon === undefined ? {} : { icon: plugin.icon })}
            pluginId={pluginId}
            {...(plugin?.title === undefined ? {} : { title: plugin.title })}
            className="size-4 shrink-0 text-muted-foreground"
            trigger="hover"
          />
          <h1 className="truncate text-sm font-medium">{plugin?.title ?? pluginId}</h1>
          <span className="truncate font-mono text-2xs text-muted-foreground">{pluginId}</span>
          {plugin?.status === "safe_disabled" && plugin.renderError === undefined ? (
            <Badge size="sm" variant="warning">
              <T>Safe disabled</T>
            </Badge>
          ) : null}
          {plugin?.loadState === "rejected" || plugin?.loadState === "error" ? (
            <Badge size="sm" variant="error">
              <T>Load error</T>
            </Badge>
          ) : null}
          {plugin?.renderError !== undefined ? (
            <Badge size="sm" variant="error">
              <T>Render error</T>
            </Badge>
          ) : null}
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void navigate({ to: "/settings/plugins" })}
        >
          <SettingsIcon className="size-3.5" />
          <T>Plugin settings</T>
        </Button>
      </header>
      <div
        data-plugin-main-route={pluginId}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {status === "idle" || status === "loading" ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            <T>Loading plugin…</T>
          </div>
        ) : fetchError !== null ? (
          <RecoveryState
            role="alert"
            tone="destructive"
            title={<T>Could not load plugins</T>}
            description={<T>The plugin catalog could not be loaded in this environment.</T>}
            detail={fetchError}
            actionError={visibleActionError}
            primaryAction={
              <Button
                size="sm"
                disabled={pendingAction !== null}
                onClick={() => void handleReload()}
              >
                <RefreshCwIcon />
                {pendingAction === "reload" ? <T>Reloading…</T> : <T>Retry</T>}
              </Button>
            }
            secondaryAction={
              <Button size="sm" variant="outline" render={<Link to="/" />}>
                <T>Back to Home</T>
              </Button>
            }
          />
        ) : plugin === undefined ? (
          <RecoveryState
            tone="neutral"
            icon={<PuzzleIcon />}
            title={<T>Plugin not found</T>}
            description={<T>No installed plugin matches this identifier.</T>}
            primaryAction={
              <Button size="sm" render={<Link to="/settings/plugins" />}>
                <T>Plugin settings</T>
              </Button>
            }
            secondaryAction={
              <Button size="sm" variant="outline" render={<Link to="/" />}>
                <T>Back to Home</T>
              </Button>
            }
          />
        ) : plugin.status === "safe_disabled" && plugin.renderError === undefined ? (
          <RecoveryState
            role="alert"
            tone="warning"
            title={<T>Plugin paused</T>}
            description={<PluginSafeModeMessage stage={plugin.safeModeStage} />}
            details={
              plugin.lastError !== undefined ? (
                <PluginErrorDetails error={plugin.lastError} />
              ) : undefined
            }
            actionError={visibleActionError}
            primaryAction={
              <Button
                size="sm"
                disabled={pendingAction !== null}
                onClick={() => void handleEnable(plugin.pluginId)}
              >
                <PowerIcon />
                {pendingAction === "enable" ? <T>Enabling…</T> : <T>Enable plugin</T>}
              </Button>
            }
            secondaryAction={
              <Button size="sm" variant="outline" render={<Link to="/settings/plugins" />}>
                <T>Plugin settings</T>
              </Button>
            }
          />
        ) : plugin.loadState === "rejected" || plugin.loadState === "error" ? (
          <RecoveryState
            role="alert"
            tone="destructive"
            title={<T>Plugin failed to load</T>}
            description={
              <T>
                The <Var>{plugin.title}</Var> module could not be loaded in this environment.
              </T>
            }
            detail={plugin.loadError}
            actionError={visibleActionError}
            primaryAction={
              <Button
                size="sm"
                disabled={pendingAction !== null}
                onClick={() => void handleReload()}
              >
                <RefreshCwIcon />
                {pendingAction === "reload" ? <T>Reloading…</T> : <T>Reload plugin</T>}
              </Button>
            }
            secondaryAction={
              <Button size="sm" variant="outline" render={<Link to="/" />}>
                <T>Back to Home</T>
              </Button>
            }
          />
        ) : plugin.renderError !== undefined ? (
          <RecoveryState
            role="alert"
            data-plugin-error-boundary={`${plugin.pluginId}:main`}
            tone="destructive"
            title={<T>Plugin render failed</T>}
            description={
              <T>
                This plugin ran into a display error and was hidden from the sidebar so Refresh
                stays usable.
              </T>
            }
            details={<PluginErrorDetails error={plugin.renderError} />}
            actionError={visibleActionError}
            primaryAction={
              <Button
                size="sm"
                disabled={pendingAction !== null}
                onClick={() => void handleReload()}
              >
                <RefreshCwIcon />
                {pendingAction === "reload" ? <T>Reloading…</T> : <T>Reload plugin</T>}
              </Button>
            }
            secondaryAction={
              <Button size="sm" variant="outline" render={<Link to="/" />}>
                <T>Back to Home</T>
              </Button>
            }
          />
        ) : plugin.status === "disabled" ? (
          <RecoveryState
            tone="neutral"
            icon={<PowerOffIcon />}
            title={<T>Plugin disabled</T>}
            description={<T>This plugin is currently disabled.</T>}
            actionError={visibleActionError}
            primaryAction={
              <Button
                size="sm"
                disabled={pendingAction !== null}
                onClick={() => void handleEnable(plugin.pluginId)}
              >
                <PowerIcon />
                {pendingAction === "enable" ? <T>Enabling…</T> : <T>Enable plugin</T>}
              </Button>
            }
            secondaryAction={
              <Button size="sm" variant="outline" render={<Link to="/settings/plugins" />}>
                <T>Plugin settings</T>
              </Button>
            }
          />
        ) : !plugin.slots.includes("main") ? (
          <RecoveryState
            tone="neutral"
            icon={<PuzzleIcon />}
            title={<T>No main view available</T>}
            description={<T>This plugin does not declare a main view slot.</T>}
            primaryAction={
              <Button size="sm" render={<Link to="/settings/plugins" />}>
                <T>Plugin settings</T>
              </Button>
            }
            secondaryAction={
              <Button size="sm" variant="outline" render={<Link to="/" />}>
                <T>Back to Home</T>
              </Button>
            }
          />
        ) : plugin.loadState === "loading" ? (
          <div className="flex flex-1 items-center justify-center p-6 text-sm text-muted-foreground">
            <T>Loading plugin module…</T>
          </div>
        ) : usePortalHost ? (
          <div ref={hostRef} className="flex min-h-0 flex-1 flex-col overflow-y-auto" />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <PluginMainSlotContent key={plugin.activationId ?? plugin.pluginId} plugin={plugin} />
          </div>
        )}
      </div>
    </SidebarInset>
  );
}
