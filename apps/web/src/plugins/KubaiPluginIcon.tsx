import type { KubaiPluginIconStyle } from "@t3tools/shared/pluginIcon";
import {
  animate,
  toSvg,
  triggerHost,
  type KubaiController,
  type KubaiIconData,
  type KubaiTrigger,
} from "kubai-icons";
import { BlocksIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { useMediaQuery } from "../hooks/useMediaQuery";
import { useClientSettings } from "../hooks/useSettings";
import { cn } from "~/lib/utils";

type KubaiIconMap = Readonly<Record<string, KubaiIconData>>;

const resolvedMaps = new Map<KubaiPluginIconStyle, KubaiIconMap>();
const pendingMaps = new Map<KubaiPluginIconStyle, Promise<KubaiIconMap>>();

function loadKubaiStyleMap(style: KubaiPluginIconStyle): Promise<KubaiIconMap> {
  const cached = resolvedMaps.get(style);
  if (cached !== undefined) return Promise.resolve(cached);
  const existing = pendingMaps.get(style);
  if (existing !== undefined) return existing;

  const loader =
    style === "duotone"
      ? import("./kubaiIconsDuotone.generated").then((mod) => mod.kubaiIcons)
      : style === "line"
        ? import("./kubaiIconsLine.generated").then((mod) => mod.kubaiIcons)
        : import("./kubaiIconsLayered.generated").then((mod) => mod.kubaiIcons);

  const tracked = loader.then((map) => {
    resolvedMaps.set(style, map);
    pendingMaps.delete(style);
    return map;
  });
  pendingMaps.set(style, tracked);
  return tracked;
}

export function KubaiPluginIcon({
  style,
  name,
  className = "size-4 shrink-0",
  animated,
  trigger = "auto",
}: {
  readonly style: KubaiPluginIconStyle;
  readonly name: string;
  readonly className?: string;
  readonly animated?: boolean;
  readonly trigger?: KubaiTrigger;
}) {
  const animateSetting = useClientSettings((settings) => settings.animatePluginIcons);
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const effectiveAnimated = (animated ?? animateSetting) && !prefersReducedMotion;
  const instanceId = useId().replaceAll(/[^a-zA-Z0-9_-]/g, "");
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const [loadedMaps, setLoadedMaps] = useState<Partial<Record<KubaiPluginIconStyle, KubaiIconMap>>>(
    () => {
      const cached = resolvedMaps.get(style);
      return cached === undefined ? {} : { [style]: cached };
    },
  );
  const iconMap = resolvedMaps.get(style) ?? loadedMaps[style];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the selected Kubai icon style chunk lazily on demand
  useEffect(() => {
    if (resolvedMaps.has(style)) return;
    let active = true;
    void loadKubaiStyleMap(style).then((loaded) => {
      if (active) {
        setLoadedMaps((current) => ({ ...current, [style]: loaded }));
      }
    });
    return () => {
      active = false;
    };
  }, [style]);

  const iconData = iconMap?.[name];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the kubai-icons SVG DOM node and attaches lazy hover/focus animation listeners until unmount or motion disable
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !iconData) return;

    const svgMarkup = toSvg(iconData, {
      size: "100%",
      id: `kpi-${instanceId}`,
      className: "size-full",
      ...(style === "line" ? { strokeWidth: 1.75 } : {}),
    });
    const parsed = new DOMParser().parseFromString(svgMarkup, "image/svg+xml");
    const svg = parsed.querySelector("svg");
    if (!svg) return;
    container.replaceChildren(container.ownerDocument.importNode(svg, true));
    const mountedSvg = container.querySelector("svg");
    if (!mountedSvg || !effectiveAnimated || trigger === "none") {
      return () => {
        container.replaceChildren();
      };
    }

    // `trigger="parent"` targets the icon's parent element rather than this wrapper span.
    const host = triggerHost(trigger === "parent" ? container : mountedSvg, iconData, trigger);
    if (!host) {
      return () => {
        container.replaceChildren();
      };
    }

    let controller: KubaiController | null = null;
    const onEnter = () => {
      if (controller === null) {
        controller = animate(mountedSvg, iconData);
      }
      controller.hover(true);
    };
    const onLeave = () => {
      controller?.hover(false);
    };
    host.addEventListener("mouseenter", onEnter);
    host.addEventListener("mouseleave", onLeave);
    host.addEventListener("focusin", onEnter);
    host.addEventListener("focusout", onLeave);

    return () => {
      host.removeEventListener("mouseenter", onEnter);
      host.removeEventListener("mouseleave", onLeave);
      host.removeEventListener("focusin", onEnter);
      host.removeEventListener("focusout", onLeave);
      controller?.destroy();
      container.replaceChildren();
    };
  }, [iconData, instanceId, effectiveAnimated, trigger, style]);

  if (!iconData) {
    return <BlocksIcon aria-hidden className={className} />;
  }

  return (
    <span
      ref={containerRef}
      aria-hidden
      className={cn("inline-flex items-center justify-center [&>svg]:block", className)}
    />
  );
}
