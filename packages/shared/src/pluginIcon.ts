import { KUBAI_PLUGIN_ICONS, type KubaiPluginIconEntry } from "./pluginIconIndex.generated.ts";

export {
  KUBAI_PLUGIN_ICON_CATEGORIES,
  KUBAI_PLUGIN_ICONS,
  type KubaiPluginIconEntry,
} from "./pluginIconIndex.generated.ts";

export type KubaiPluginIconStyle = "duotone" | "line" | "layered";

export const DEFAULT_KUBAI_ICON_STYLE: KubaiPluginIconStyle = "duotone";

export const KUBAI_ICON_STYLES: ReadonlyArray<KubaiPluginIconStyle> = [
  "duotone",
  "line",
  "layered",
];

export type ParsedPluginIcon =
  | { readonly kind: "kubai"; readonly style: KubaiPluginIconStyle; readonly name: string }
  | { readonly kind: "lucide"; readonly name: string }
  | { readonly kind: "emoji"; readonly emoji: string }
  | { readonly kind: "asset"; readonly path: string };

const LEGACY_LUCIDE_ALIASES: Readonly<Record<string, string>> = {
  "bar-chart": "bar-chart-3",
  book: "book-open",
  chart: "bar-chart-3",
};

const KUBAI_STYLE_SET: ReadonlySet<string> = new Set(KUBAI_ICON_STYLES);
const KUBAI_ICON_NAME_SET: ReadonlySet<string> = new Set(
  KUBAI_PLUGIN_ICONS.map((entry) => entry.name),
);

export function isKubaiPluginIconStyle(value: string): value is KubaiPluginIconStyle {
  return KUBAI_STYLE_SET.has(value);
}

export function hasKubaiPluginIcon(name: string): boolean {
  return KUBAI_ICON_NAME_SET.has(name);
}

function isGlyphIcon(value: string): boolean {
  return value.length > 0 && value.length <= 8 && !/^[a-z0-9_.:/-]+$/i.test(value);
}

function isSafeRelativeAssetPath(value: string): boolean {
  const normalized = value.replace(/^\.\//, "");
  if (normalized.length === 0 || /[\\:\0?#]/.test(normalized)) return false;
  return normalized.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

export function parsePluginIcon(value: string | undefined | null): ParsedPluginIcon | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("kubai:")) {
    const parts = trimmed.slice("kubai:".length).split(":");
    if (parts.length === 1) {
      const name = parts[0]?.trim().toLowerCase() ?? "";
      return name ? { kind: "kubai", style: DEFAULT_KUBAI_ICON_STYLE, name } : null;
    }
    if (parts.length === 2) {
      const style = parts[0]?.trim().toLowerCase() ?? "";
      const name = parts[1]?.trim().toLowerCase() ?? "";
      if (isKubaiPluginIconStyle(style) && name) {
        return { kind: "kubai", style, name };
      }
      return null;
    }
    return null;
  }

  if (trimmed.startsWith("lucide:")) {
    const raw = trimmed.slice("lucide:".length).trim().toLowerCase();
    if (!raw) return null;
    return { kind: "lucide", name: LEGACY_LUCIDE_ALIASES[raw] ?? raw };
  }

  if (trimmed.startsWith("emoji:")) {
    const emoji = trimmed.slice("emoji:".length).trim();
    return emoji ? { kind: "emoji", emoji } : null;
  }

  if (trimmed.startsWith("asset:")) {
    const assetPath = trimmed.slice("asset:".length).trim().replace(/^\.\//, "");
    return isSafeRelativeAssetPath(assetPath) ? { kind: "asset", path: assetPath } : null;
  }

  if (isGlyphIcon(trimmed)) {
    return { kind: "emoji", emoji: trimmed };
  }

  const lower = trimmed.toLowerCase();
  return { kind: "lucide", name: LEGACY_LUCIDE_ALIASES[lower] ?? lower };
}

export function formatPluginIcon(icon: ParsedPluginIcon): string {
  switch (icon.kind) {
    case "kubai":
      return `kubai:${icon.style}:${icon.name}`;
    case "lucide":
      return `lucide:${icon.name}`;
    case "emoji":
      return `emoji:${icon.emoji}`;
    case "asset":
      return `asset:${icon.path}`;
  }
}

export function formatPluginIconLabel(name: string): string {
  return name
    .split("-")
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

const ZH_SYNONYMS: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["账本", ["ledger", "wallet", "coins", "receipt", "bank", "chart", "finance", "money"]],
  ["财务", ["finance", "wallet", "coins", "dollar", "money", "bank", "chart"]],
  ["监控", ["monitor", "activity", "eye", "radar", "gauge", "bell", "alert"]],
  ["文档", ["file", "document", "book", "notebook", "page", "text"]],
  ["笔记", ["note", "notebook", "pen", "book", "file"]],
  ["知识", ["book", "brain", "library", "graduation", "lightbulb"]],
  ["部署", ["rocket", "server", "cloud", "upload", "terminal", "deploy"]],
  ["机器", ["bot", "robot", "cpu", "sparkles", "brain"]],
  ["助手", ["bot", "sparkles", "message", "brain", "compass"]],
  ["日程", ["calendar", "clock", "schedule", "alarm", "time"]],
  ["时间", ["clock", "timer", "hourglass", "calendar"]],
  ["任务", ["check", "list", "clipboard", "kanban", "target", "flag"]],
  ["搜索", ["search", "compass", "radar", "eye", "globe"]],
  ["邮件", ["mail", "envelope", "inbox", "send"]],
  ["消息", ["message", "chat", "mail", "bell", "inbox"]],
  ["通知", ["bell", "alarm", "megaphone", "message"]],
  ["代码", ["code", "terminal", "git", "bug", "braces", "cpu"]],
  ["开发", ["code", "terminal", "wrench", "cpu", "layers", "bug"]],
  ["数据", ["database", "server", "chart", "table", "hard-drive"]],
  ["分析", ["chart", "analytics", "bar", "pie", "trend", "gauge"]],
  ["图表", ["chart", "bar", "pie", "graph", "trend"]],
  ["安全", ["shield", "lock", "key", "fingerprint", "eye"]],
  ["设置", ["settings", "cog", "gear", "sliders", "wrench"]],
  ["工具", ["wrench", "hammer", "tools", "sliders", "screwdriver"]],
  ["文件", ["folder", "file", "archive", "document", "briefcase"]],
  ["项目", ["briefcase", "folder", "kanban", "layers", "rocket"]],
  ["网站", ["globe", "browser", "window", "link", "compass"]],
  ["浏览器", ["globe", "compass", "window", "monitor"]],
  ["媒体", ["play", "video", "music", "image", "camera"]],
  ["图片", ["image", "camera", "palette", "photo"]],
  ["视频", ["video", "film", "play", "camera"]],
  ["音频", ["music", "headphones", "mic", "volume"]],
  ["购物", ["shopping", "cart", "bag", "store", "tag"]],
  ["商店", ["store", "shopping", "bag", "package"]],
  ["团队", ["users", "people", "user", "handshake"]],
  ["用户", ["user", "users", "person", "profile"]],
  ["测试", ["flask", "bug", "check", "shield"]],
  ["科学", ["flask", "atom", "microscope", "dna"]],
  ["游戏", ["gamepad", "trophy", "joystick"]],
  ["地图", ["map", "compass", "pin", "globe"]],
  ["插件", ["puzzle", "plug", "blocks", "layers"]],
  ["工作流", ["workflow", "git", "layers", "zap", "bolt"]],
  ["自动", ["zap", "bolt", "sparkles", "bot", "cog"]],
  ["巡检", ["radar", "eye", "shield", "search", "activity"]],
  ["机会", ["compass", "lightbulb", "target", "rocket", "sparkles"]],
  ["创业", ["rocket", "briefcase", "compass", "lightbulb", "coins"]],
];

function extractTokens(text: string): ReadonlyArray<string> {
  const lower = text.toLowerCase();
  const tokens = new Set<string>();
  for (const match of lower.matchAll(/[a-z0-9]+/g)) {
    const token = match[0];
    if (token.length >= 2) tokens.add(token);
  }
  for (const [zh, aliases] of ZH_SYNONYMS) {
    if (lower.includes(zh)) {
      for (const alias of aliases) tokens.add(alias);
    }
  }
  return [...tokens];
}

function stableHash(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export interface PluginIconMatchInput {
  readonly pluginId?: string;
  readonly title?: string;
  readonly description?: string;
  readonly slots?: ReadonlyArray<string>;
}

export interface PluginIconCandidate {
  readonly icon: string;
  readonly name: string;
  readonly category: string;
  readonly score: number;
}

export function searchKubaiPluginIcons(
  query: string,
  limit = 120,
): ReadonlyArray<KubaiPluginIconEntry> {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return KUBAI_PLUGIN_ICONS.slice(0, limit);
  const tokens = extractTokens(trimmed);
  const normalized = trimmed.replaceAll(/\s+/g, "-");
  const scored: Array<{ readonly entry: KubaiPluginIconEntry; readonly score: number }> = [];

  for (const entry of KUBAI_PLUGIN_ICONS) {
    let score = 0;
    if (entry.name === normalized) score += 100;
    else if (entry.name.startsWith(normalized)) score += 60;
    else if (entry.name.includes(normalized)) score += 35;

    for (const token of tokens) {
      if (entry.name === token) score += 40;
      else if (entry.name.includes(token)) score += 20;
      if (entry.category === token) score += 12;
      for (const tag of entry.tags) {
        const lowerTag = tag.toLowerCase();
        if (lowerTag === token) score += 22;
        else if (lowerTag.includes(token)) score += 10;
      }
    }

    if (score > 0) scored.push({ entry, score });
  }

  scored.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name));
  return scored.slice(0, limit).map((item) => item.entry);
}

const FALLBACK_ICON_NAMES = [
  "puzzle",
  "blocks",
  "layers",
  "compass",
  "rocket",
  "sparkles",
  "wrench",
  "terminal",
  "briefcase",
  "cpu",
  "globe",
  "folder",
] as const;

export function rankPluginIconsLocal(
  input: PluginIconMatchInput,
  limit = 5,
  style: KubaiPluginIconStyle = DEFAULT_KUBAI_ICON_STYLE,
): ReadonlyArray<PluginIconCandidate> {
  const primaryText = [input.pluginId, input.title].filter(Boolean).join(" ");
  const secondaryText = [input.description, input.slots?.join(" ")].filter(Boolean).join(" ");
  const primaryTokens = extractTokens(primaryText);
  const secondaryTokens = extractTokens(secondaryText);

  const scored: Array<PluginIconCandidate> = [];
  for (const entry of KUBAI_PLUGIN_ICONS) {
    let score = 0;
    const nameParts = entry.name.split("-");

    for (const token of primaryTokens) {
      if (entry.name === token) score += 60;
      else if (nameParts.includes(token)) score += 35;
      else if (entry.name.includes(token)) score += 18;
      if (entry.category === token) score += 14;
      for (const tag of entry.tags) {
        const lowerTag = tag.toLowerCase();
        if (lowerTag === token) score += 24;
        else if (lowerTag.includes(token)) score += 10;
      }
    }

    for (const token of secondaryTokens) {
      if (entry.name === token) score += 25;
      else if (nameParts.includes(token)) score += 14;
      else if (entry.name.includes(token)) score += 6;
      for (const tag of entry.tags) {
        const lowerTag = tag.toLowerCase();
        if (lowerTag === token) score += 10;
        else if (lowerTag.includes(token)) score += 4;
      }
    }

    if (score > 0) {
      scored.push({
        icon: `kubai:${style}:${entry.name}`,
        name: entry.name,
        category: entry.category,
        score,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const top = scored.slice(0, limit);
  if (top.length >= limit) return top;

  const seen = new Set(top.map((item) => item.name));
  const seed = stableHash(primaryText || "plugin");
  for (let offset = 0; offset < FALLBACK_ICON_NAMES.length && top.length < limit; offset += 1) {
    const name = FALLBACK_ICON_NAMES[(seed + offset) % FALLBACK_ICON_NAMES.length]!;
    if (seen.has(name) || !hasKubaiPluginIcon(name)) continue;
    const entry = KUBAI_PLUGIN_ICONS.find((item) => item.name === name);
    top.push({
      icon: `kubai:${style}:${name}`,
      name,
      category: entry?.category ?? "tools",
      score: 0,
    });
    seen.add(name);
  }

  return top;
}

export function buildPluginIconPrompt(
  input: PluginIconMatchInput,
  candidates: ReadonlyArray<PluginIconCandidate>,
): string {
  const candidateLines = candidates
    .map((candidate) => `- ${candidate.name} (${candidate.category})`)
    .join("\n");
  const context = [
    input.pluginId ? `id: ${input.pluginId}` : null,
    input.title ? `title: ${input.title}` : null,
    input.description ? `description: ${input.description}` : null,
    input.slots && input.slots.length > 0 ? `slots: ${input.slots.join(", ")}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  return [
    "Choose the 5 best-matching icon names for this Refresh plugin, ordered from best to least fit.",
    "Pick strictly from the candidate list below. Return ONLY a comma-separated list of icon names, with no extra text.",
    "",
    "Plugin:",
    context,
    "",
    "Candidates:",
    candidateLines,
  ].join("\n");
}

export function parsePluginIconLlmSelection(
  rawText: string,
  candidates: ReadonlyArray<PluginIconCandidate>,
  limit = 5,
): ReadonlyArray<PluginIconCandidate> | null {
  const byName = new Map(candidates.map((candidate) => [candidate.name.toLowerCase(), candidate]));
  const picked: Array<PluginIconCandidate> = [];
  const seen = new Set<string>();

  for (const part of rawText.split(/[\n,;`"'[\]()]+/)) {
    const normalized = part
      .trim()
      .toLowerCase()
      .replace(/^[-*]\s*/, "");
    if (!normalized || seen.has(normalized)) continue;
    const match = byName.get(normalized);
    if (!match) continue;
    picked.push(match);
    seen.add(normalized);
    if (picked.length >= limit) break;
  }

  if (picked.length === 0) return null;
  for (const candidate of candidates) {
    if (picked.length >= limit) break;
    if (seen.has(candidate.name)) continue;
    picked.push(candidate);
    seen.add(candidate.name);
  }
  return picked;
}
