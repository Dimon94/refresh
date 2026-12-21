import type { PluginIconSuggestion } from "@t3tools/contracts";
import {
  DEFAULT_KUBAI_ICON_STYLE,
  formatPluginIcon,
  formatPluginIconLabel,
  KUBAI_ICON_STYLES,
  parsePluginIcon,
  searchKubaiPluginIcons,
  type KubaiPluginIconStyle,
} from "@t3tools/shared/pluginIcon";
import { T, useGT } from "gt-react";
import { CompassIcon, Loader2Icon, SearchIcon } from "lucide-react";
import { useState } from "react";

import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "~/lib/utils";
import {
  EmojiIconPickerPanel,
  ICON_PICKER_GRID_CLASS_NAME,
  ICON_PICKER_OPTION_CLASS_NAME,
  ICON_PICKER_SELECTED_OPTION_CLASS_NAME,
  LucideIconPickerPanel,
} from "../components/iconPicker/IconPickerPanels";
import { firstEmoji } from "../projectIconOptions";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../components/ui/input-group";
import { ScrollArea } from "../components/ui/scroll-area";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../components/ui/tabs";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { KubaiPluginIcon } from "./KubaiPluginIcon";
import { PluginIcon } from "./PluginIcon";
import { setPluginIcon, suggestPluginIcon } from "./pluginHostStore";

type PickerTab = "kubai" | "lucide" | "emoji";

export interface PluginIconPickerTarget {
  readonly pluginId: string;
  readonly title: string;
  readonly icon?: string;
  readonly defaultIcon?: string;
  readonly iconOverride?: string;
}

export function PluginIconPickerDialog({
  plugin,
  onClose,
}: {
  readonly plugin: PluginIconPickerTarget;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const parsedInitial = parsePluginIcon(plugin.iconOverride ?? plugin.icon);

  const [tab, setTab] = useState<PickerTab>(
    parsedInitial?.kind === "lucide"
      ? "lucide"
      : parsedInitial?.kind === "emoji"
        ? "emoji"
        : "kubai",
  );
  const [kubaiStyle, setKubaiStyle] = useState<KubaiPluginIconStyle>(
    parsedInitial?.kind === "kubai" ? parsedInitial.style : DEFAULT_KUBAI_ICON_STYLE,
  );
  const [selectedIcon, setSelectedIcon] = useState<string>(
    plugin.iconOverride ?? plugin.icon ?? `kubai:${DEFAULT_KUBAI_ICON_STYLE}:puzzle`,
  );
  const [emojiInput, setEmojiInput] = useState(
    parsedInitial?.kind === "emoji" ? parsedInitial.emoji : "🧩",
  );
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  const [suggestions, setSuggestions] = useState<ReadonlyArray<PluginIconSuggestion>>([]);
  const [suggestionMethod, setSuggestionMethod] = useState<"llm" | "local" | null>(null);

  const kubaiMatches = searchKubaiPluginIcons(query, query.trim() ? 96 : 160);

  function selectKubai(name: string, style: KubaiPluginIconStyle = kubaiStyle) {
    setSelectedIcon(formatPluginIcon({ kind: "kubai", style, name }));
  }

  function handleStyleChange(nextStyle: KubaiPluginIconStyle) {
    setKubaiStyle(nextStyle);
    const current = parsePluginIcon(selectedIcon);
    if (current?.kind === "kubai") {
      setSelectedIcon(formatPluginIcon({ kind: "kubai", style: nextStyle, name: current.name }));
    }
  }

  async function handleSmartMatch() {
    setSuggesting(true);
    setSaveError(null);
    try {
      const response = await suggestPluginIcon(plugin.pluginId);
      setSuggestions(response.suggestions);
      setSuggestionMethod(response.method);
      const top = response.suggestions[0];
      if (top) {
        setTab("kubai");
        setSelectedIcon(formatPluginIcon({ kind: "kubai", style: kubaiStyle, name: top.name }));
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
    }
    setSuggesting(false);
  }

  async function commit(nextIcon: string | null) {
    setSaving(true);
    setSaveError(null);
    try {
      await setPluginIcon(plugin.pluginId, nextIcon);
      onClose();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : String(error));
      setSaving(false);
    }
  }

  const parsedSelected = parsePluginIcon(selectedIcon);
  const styleLabel = (style: KubaiPluginIconStyle) =>
    style === "duotone" ? gt`Duotone` : style === "line" ? gt`Line` : gt`Layered`;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <div className="flex items-center gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-foreground">
              <PluginIcon
                icon={selectedIcon}
                pluginId={plugin.pluginId}
                title={plugin.title}
                className="size-5 shrink-0"
                trigger="hover"
              />
            </span>
            <div className="min-w-0 flex-1">
              <DialogTitle>
                <T>Plugin icon</T>
              </DialogTitle>
              <DialogDescription>
                <span className="block truncate">{plugin.title}</span>
              </DialogDescription>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={suggesting || saving}
              onClick={() => void handleSmartMatch()}
            >
              {suggesting ? (
                <Loader2Icon
                  aria-hidden
                  ref={observeVisibleAnimation}
                  className="size-3.5 motion-safe:visible-animate-spin"
                />
              ) : (
                <CompassIcon aria-hidden className="size-3.5" />
              )}
              <T>Smart match</T>
            </Button>
          </div>
        </DialogHeader>

        <DialogPanel>
          <div className="space-y-3">
            {suggestions.length > 0 ? (
              <div className="rounded-lg border border-border bg-muted/30 px-3 py-2">
                <div className="mb-1.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span className="font-medium">
                    <T>Recommended</T>
                  </span>
                  <span>
                    {suggestionMethod === "llm" ? (
                      <T>Matched by text model</T>
                    ) : (
                      <T>Matched by local index</T>
                    )}
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {suggestions.map((item) => {
                    const active =
                      parsedSelected?.kind === "kubai" && parsedSelected.name === item.name;
                    return (
                      <button
                        key={item.name}
                        type="button"
                        aria-label={formatPluginIconLabel(item.name)}
                        aria-pressed={active}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          active && "ring-1 ring-inset ring-ring",
                        )}
                        onClick={() => {
                          setTab("kubai");
                          selectKubai(item.name);
                        }}
                      >
                        <KubaiPluginIcon
                          style={kubaiStyle}
                          name={item.name}
                          className="size-4 shrink-0"
                          trigger="parent"
                        />
                        <span>{formatPluginIconLabel(item.name)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            <Tabs
              value={tab}
              onValueChange={(value) => {
                if (value === "kubai" || value === "lucide" || value === "emoji") {
                  setTab(value);
                }
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <TabsList aria-label={gt`Icon type`} variant="segmented">
                  <TabsTab value="kubai">
                    <T>Kubai</T>
                  </TabsTab>
                  <TabsTab value="lucide">
                    <T>Lucide</T>
                  </TabsTab>
                  <TabsTab value="emoji">
                    <T>Emoji</T>
                  </TabsTab>
                </TabsList>

                {tab === "kubai" ? (
                  <ToggleGroup
                    aria-label={gt`Kubai icon style`}
                    value={[kubaiStyle]}
                    onValueChange={(next) => {
                      const value = next[0];
                      if (value === "duotone" || value === "line" || value === "layered") {
                        handleStyleChange(value);
                      }
                    }}
                  >
                    {KUBAI_ICON_STYLES.map((style) => (
                      <Toggle key={style} value={style} size="sm">
                        {styleLabel(style)}
                      </Toggle>
                    ))}
                  </ToggleGroup>
                ) : null}
              </div>

              <TabsPanel value="kubai">
                <div className="mt-3 space-y-3">
                  <InputGroup>
                    <InputGroupAddon>
                      <SearchIcon aria-hidden className="size-3.5" />
                    </InputGroupAddon>
                    {/* Native search inputs clear on Escape even during IME composition. */}
                    <InputGroupInput
                      type="text"
                      role="searchbox"
                      size="sm"
                      value={query}
                      autoComplete="off"
                      onChange={(event) => setQuery(event.currentTarget.value)}
                      onKeyDown={(event) => {
                        if (
                          event.key !== "Escape" ||
                          event.nativeEvent.isComposing ||
                          event.keyCode === 229
                        )
                          return;
                        if (!query && !event.repeat) return;
                        event.stopPropagation();
                        setQuery("");
                      }}
                      placeholder={gt`Search Kubai icons (EN / 中文)…`}
                      aria-label={gt`Search icons`}
                    />
                  </InputGroup>
                  <div className="rounded-lg border border-border/70 p-2">
                    <div className="h-64">
                      <ScrollArea scrollFade>
                        <div className="p-0.5">
                          {kubaiMatches.length === 0 ? (
                            <p className="py-8 text-center text-xs text-muted-foreground">
                              <T>No matching icons.</T>
                            </p>
                          ) : (
                            <div className={ICON_PICKER_GRID_CLASS_NAME}>
                              {kubaiMatches.map((entry) => {
                                const active =
                                  parsedSelected?.kind === "kubai" &&
                                  parsedSelected.name === entry.name;
                                const label = formatPluginIconLabel(entry.name);
                                return (
                                  <button
                                    key={entry.name}
                                    type="button"
                                    aria-label={label}
                                    aria-pressed={active}
                                    className={cn(
                                      ICON_PICKER_OPTION_CLASS_NAME,
                                      active && ICON_PICKER_SELECTED_OPTION_CLASS_NAME,
                                    )}
                                    onClick={() => selectKubai(entry.name)}
                                  >
                                    <KubaiPluginIcon
                                      style={kubaiStyle}
                                      name={entry.name}
                                      className="size-4.5 shrink-0"
                                      trigger="parent"
                                    />
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </ScrollArea>
                    </div>
                  </div>
                </div>
              </TabsPanel>

              <TabsPanel value="lucide">
                <div className="mt-3">
                  <LucideIconPickerPanel
                    selected={parsedSelected?.kind === "lucide" ? parsedSelected.name : null}
                    onSelect={(name) => setSelectedIcon(formatPluginIcon({ kind: "lucide", name }))}
                    query={query}
                    onQueryChange={setQuery}
                    inputSize="sm"
                    searchAriaLabel={gt`Search icons`}
                    searchPlaceholder={gt`Search Lucide icons…`}
                    emptyMessage={<T>No matching icons.</T>}
                    scrollContainerClassName="rounded-lg border border-border/70 p-2"
                  />
                </div>
              </TabsPanel>

              <TabsPanel value="emoji">
                <div className="mt-3">
                  <EmojiIconPickerPanel
                    selectedEmoji={parsedSelected?.kind === "emoji" ? parsedSelected.emoji : null}
                    customEmoji={emojiInput}
                    onSelectEmoji={(emoji) => {
                      setEmojiInput(emoji);
                      setSelectedIcon(formatPluginIcon({ kind: "emoji", emoji }));
                    }}
                    onCustomEmojiChange={(raw) => {
                      setEmojiInput(raw);
                      const parsed = firstEmoji(raw);
                      if (parsed)
                        setSelectedIcon(formatPluginIcon({ kind: "emoji", emoji: parsed }));
                    }}
                    emojiTextClassName="text-base"
                    inputSize="sm"
                    customEmojiLabel={null}
                    customEmojiPlaceholder={gt`Type or paste an emoji…`}
                    customEmojiPosition="top"
                    scrollContainerClassName="rounded-lg border border-border/70 p-2"
                    scrollHeightClassName="h-64"
                  />
                </div>
              </TabsPanel>
            </Tabs>

            {saveError !== null ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                {saveError}
              </p>
            ) : null}
          </div>
        </DialogPanel>

        <DialogFooter className="flex items-center justify-between">
          <div>
            {plugin.iconOverride !== undefined ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => void commit(null)}
              >
                <T>Reset to default</T>
              </Button>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onClose}>
              <T>Cancel</T>
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving || parsedSelected === null}
              onClick={() => void commit(selectedIcon)}
            >
              <T>Save</T>
            </Button>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
