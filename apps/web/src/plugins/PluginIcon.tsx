import {
  ActivityIcon,
  BarChart3Icon,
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

const PLUGIN_ICON_MAP: Readonly<Record<string, LucideIcon>> = {
  activity: ActivityIcon,
  "bar-chart": BarChart3Icon,
  book: BookOpenIcon,
  bot: BotIcon,
  briefcase: BriefcaseIcon,
  chart: BarChart3Icon,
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

function isGlyphIcon(value: string): boolean {
  return value.length > 0 && value.length <= 4 && !/^[a-z0-9_-]+$/i.test(value);
}

export function PluginIcon({
  icon,
  className = "size-4 shrink-0",
}: {
  readonly icon?: string;
  readonly className?: string;
}) {
  const trimmed = icon?.trim();
  if (trimmed) {
    const Mapped = PLUGIN_ICON_MAP[trimmed.toLowerCase()];
    if (Mapped) {
      return <Mapped aria-hidden className={className} />;
    }
    if (isGlyphIcon(trimmed)) {
      return (
        <span
          aria-hidden
          className="inline-flex size-4 shrink-0 items-center justify-center text-sm leading-none"
        >
          {trimmed}
        </span>
      );
    }
  }
  return <PuzzleIcon aria-hidden className={className} />;
}
