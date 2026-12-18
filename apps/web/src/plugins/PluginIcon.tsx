import { pluginClientRoutePath } from "@t3tools/contracts";
import { parsePluginIcon, rankPluginIconsLocal } from "@t3tools/shared/pluginIcon";
import type { KubaiTrigger } from "kubai-icons";
import {
  ActivityIcon,
  BarChart3Icon,
  BlocksIcon,
  BookOpenIcon,
  BotIcon,
  BriefcaseIcon,
  ClockIcon,
  CoinsIcon,
  CompassIcon,
  DatabaseIcon,
  FileTextIcon,
  FolderIcon,
  GlobeIcon,
  LayersIcon,
  PuzzleIcon,
  RocketIcon,
  SettingsIcon,
  ShieldIcon,
  TerminalIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";
import { createElement, lazy, Suspense } from "react";

import { useClientSettings } from "../hooks/useSettings";

const PLUGIN_ICON_MAP: Readonly<Record<string, LucideIcon>> = {
  activity: ActivityIcon,
  "bar-chart-3": BarChart3Icon,
  "book-open": BookOpenIcon,
  bot: BotIcon,
  briefcase: BriefcaseIcon,
  clock: ClockIcon,
  coins: CoinsIcon,
  compass: CompassIcon,
  database: DatabaseIcon,
  "file-text": FileTextIcon,
  folder: FolderIcon,
  globe: GlobeIcon,
  layers: LayersIcon,
  puzzle: PuzzleIcon,
  rocket: RocketIcon,
  settings: SettingsIcon,
  shield: ShieldIcon,
  terminal: TerminalIcon,
  wrench: WrenchIcon,
};

const LazyLucidePluginIcon = lazy(() =>
  import("../lib/lucideIconByName").then(({ lucideIconByName }) => ({
    default: function LazyLucidePluginIcon({
      name,
      className,
    }: {
      readonly name: string;
      readonly className: string;
    }) {
      return createElement(lucideIconByName(name) ?? BlocksIcon, {
        "aria-hidden": true,
        className,
      });
    },
  })),
);

const LazyKubaiPluginIcon = lazy(() =>
  import("./KubaiPluginIcon").then((mod) => ({ default: mod.KubaiPluginIcon })),
);

export function PluginIcon({
  icon,
  pluginId,
  title,
  className = "size-4 shrink-0",
  animated,
  trigger = "auto",
}: {
  readonly icon?: string;
  readonly pluginId?: string;
  readonly title?: string;
  readonly className?: string;
  readonly animated?: boolean;
  readonly trigger?: KubaiTrigger;
}) {
  const animateSetting = useClientSettings((settings) => settings.animatePluginIcons);
  const effectiveAnimated = animated ?? animateSetting;

  const explicit = parsePluginIcon(icon);
  const resolved =
    explicit ??
    (pluginId || title
      ? parsePluginIcon(
          rankPluginIconsLocal(
            {
              ...(pluginId === undefined ? {} : { pluginId }),
              ...(title === undefined ? {} : { title }),
            },
            1,
          )[0]?.icon,
        )
      : null);

  if (resolved?.kind === "kubai") {
    return (
      <Suspense fallback={<BlocksIcon aria-hidden className={className} />}>
        <LazyKubaiPluginIcon
          style={resolved.style}
          name={resolved.name}
          className={className}
          animated={effectiveAnimated}
          trigger={trigger}
        />
      </Suspense>
    );
  }

  if (resolved?.kind === "lucide") {
    const Mapped = PLUGIN_ICON_MAP[resolved.name];
    if (Mapped) {
      return <Mapped aria-hidden className={className} />;
    }
    return (
      <Suspense fallback={<BlocksIcon aria-hidden className={className} />}>
        <LazyLucidePluginIcon name={resolved.name} className={className} />
      </Suspense>
    );
  }

  if (resolved?.kind === "emoji") {
    return (
      <span
        aria-hidden
        className="inline-flex size-4 shrink-0 items-center justify-center text-sm leading-none"
      >
        {resolved.emoji}
      </span>
    );
  }

  if (resolved?.kind === "asset" && pluginId) {
    const encoded = resolved.path.split("/").map(encodeURIComponent).join("/");
    return (
      <img
        src={pluginClientRoutePath(pluginId, encoded)}
        alt=""
        aria-hidden
        className={className}
      />
    );
  }

  return <BlocksIcon aria-hidden className={className} />;
}
