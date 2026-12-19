import { formatPluginIconLabel } from "@t3tools/shared/pluginIcon";
import { T, useGT, useMessages, type Msg } from "gt-react";
import { SearchIcon } from "lucide-react";
import { createElement, useState, type KeyboardEvent, type ReactNode } from "react";

import { lucideIconByName } from "~/lib/lucideIconByName";
import { cn } from "~/lib/utils";
import {
  filterProjectIconNames,
  firstEmoji,
  PROJECT_EMOJI_CATEGORIES,
  PROJECT_ICON_CATEGORIES,
} from "~/projectIconOptions";
import { Input, type InputProps } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { ScrollArea } from "../ui/scroll-area";

export const ICON_PICKER_OPTION_CLASS_NAME =
  "flex size-9 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring forced-colors:aria-pressed:outline-2 forced-colors:aria-pressed:outline-solid forced-colors:aria-pressed:-outline-offset-2 forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-dashed forced-colors:focus-visible:-outline-offset-2 forced-colors:aria-pressed:focus-visible:outline-4 forced-colors:aria-pressed:focus-visible:outline-double forced-colors:aria-pressed:focus-visible:-outline-offset-4";
export const ICON_PICKER_SELECTED_OPTION_CLASS_NAME =
  "bg-accent text-foreground ring-1 ring-inset ring-border";
export const ICON_PICKER_GRID_CLASS_NAME =
  "grid grid-cols-[repeat(auto-fill,minmax(2.25rem,1fr))] gap-0.5";

function resolveMessage(m: ReturnType<typeof useMessages>, label: string | Msg): string {
  return typeof label === "string" ? label : m(label);
}

export function PickerIcon({ name }: { readonly name: string }) {
  const icon = lucideIconByName(name);
  return icon ? createElement(icon, { "aria-hidden": true, className: "size-4.5" }) : null;
}

export function PickerSectionLabel({ children }: { readonly children: ReactNode }) {
  return <div className="mb-1.5 text-xs font-medium text-muted-foreground">{children}</div>;
}

export function IconPickerGrid({
  names,
  selected,
  selectedClassName,
  onSelect,
}: {
  readonly names: ReadonlyArray<string>;
  readonly selected: string | null;
  readonly selectedClassName?: string | undefined;
  readonly onSelect: (name: string) => void;
}) {
  return (
    <div className={ICON_PICKER_GRID_CLASS_NAME}>
      {names.map((name) => (
        <button
          key={name}
          type="button"
          aria-label={formatPluginIconLabel(name)}
          aria-pressed={selected === name}
          className={cn(
            ICON_PICKER_OPTION_CLASS_NAME,
            selected === name && [ICON_PICKER_SELECTED_OPTION_CLASS_NAME, selectedClassName],
          )}
          onClick={() => onSelect(name)}
        >
          <PickerIcon name={name} />
        </button>
      ))}
    </div>
  );
}

export function LucideIconPickerPanel({
  selected,
  onSelect,
  currentIcons,
  selectedClassName,
  query,
  onQueryChange,
  inputSize,
  searchAriaLabel,
  searchPlaceholder,
  emptyMessage,
  scrollContainerClassName,
  scrollHeightClassName = "h-64",
}: {
  readonly selected: string | null;
  readonly onSelect: (name: string) => void;
  readonly currentIcons?: ReadonlyArray<string | null> | undefined;
  readonly selectedClassName?: string | undefined;
  readonly query?: string | undefined;
  readonly onQueryChange?: ((query: string) => void) | undefined;
  readonly inputSize?: InputProps["size"] | undefined;
  readonly searchAriaLabel?: string | undefined;
  readonly searchPlaceholder?: string | undefined;
  readonly emptyMessage?: ReactNode | undefined;
  readonly scrollContainerClassName?: string | undefined;
  readonly scrollHeightClassName?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [uncontrolledQuery, setUncontrolledQuery] = useState("");
  const activeQuery = query ?? uncontrolledQuery;
  const setActiveQuery = (next: string) => {
    if (query === undefined) {
      setUncontrolledQuery(next);
    }
    onQueryChange?.(next);
  };

  const matches = filterProjectIconNames(activeQuery);
  // A saved or picked icon outside the curated categories stays visible at the top.
  const current = currentIcons
    ? [...new Set(currentIcons)].filter(
        (name): name is string => name !== null && !matches.includes(name),
      )
    : [];

  return (
    <div className="space-y-3">
      <InputGroup>
        <InputGroupAddon>
          <SearchIcon aria-hidden />
        </InputGroupAddon>
        {/* Native search inputs clear on Escape even during IME composition. */}
        <InputGroupInput
          type="text"
          role="searchbox"
          {...(inputSize === undefined ? {} : { size: inputSize })}
          value={activeQuery}
          aria-label={searchAriaLabel ?? gt`Search Lucide icons`}
          placeholder={searchPlaceholder ?? gt`Search all Lucide icons`}
          autoComplete="off"
          onChange={(event) => setActiveQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229)
              return;
            if (!activeQuery && !event.repeat) return;
            event.stopPropagation();
            setActiveQuery("");
          }}
        />
      </InputGroup>
      {/* A fixed height keeps the centered dialog still as results change; the wrapper
        sizes it because ScrollArea's own `size-full` beats a height class. */}
      <div className={scrollContainerClassName}>
        <div className={scrollHeightClassName}>
          <ScrollArea scrollFade>
            <div className="space-y-3 p-0.5">
              {activeQuery.trim() ? (
                matches.length > 0 ? (
                  <IconPickerGrid
                    names={matches}
                    selected={selected}
                    selectedClassName={selectedClassName}
                    onSelect={onSelect}
                  />
                ) : (
                  <p className="py-10 text-center text-sm text-muted-foreground">
                    {emptyMessage ?? <T>No icons found.</T>}
                  </p>
                )
              ) : (
                <>
                  {current.length > 0 ? (
                    <section>
                      <PickerSectionLabel>
                        <T>Current</T>
                      </PickerSectionLabel>
                      <IconPickerGrid
                        names={current}
                        selected={selected}
                        selectedClassName={selectedClassName}
                        onSelect={onSelect}
                      />
                    </section>
                  ) : null}
                  {PROJECT_ICON_CATEGORIES.map((category) => {
                    const label = resolveMessage(m, category.label);
                    return (
                      <section key={category.icons[0]} aria-label={label}>
                        <PickerSectionLabel>{label}</PickerSectionLabel>
                        <IconPickerGrid
                          names={category.icons}
                          selected={selected}
                          selectedClassName={selectedClassName}
                          onSelect={onSelect}
                        />
                      </section>
                    );
                  })}
                </>
              )}
            </div>
          </ScrollArea>
        </div>
      </div>
    </div>
  );
}

export function EmojiIconPickerPanel({
  selectedEmoji,
  customEmoji,
  onSelectEmoji,
  onCustomEmojiChange,
  emojiTextClassName = "text-xl",
  inputSize,
  customEmojiLabel,
  customEmojiPlaceholder,
  customEmojiPosition = "bottom",
  scrollContainerClassName,
  scrollHeightClassName = "h-56",
  onCustomEmojiKeyDown,
}: {
  readonly selectedEmoji: string | null;
  readonly customEmoji: string;
  readonly onSelectEmoji: (emoji: string) => void;
  readonly onCustomEmojiChange: (value: string) => void;
  readonly emojiTextClassName?: string | undefined;
  readonly inputSize?: InputProps["size"] | undefined;
  readonly customEmojiLabel?: ReactNode | null | undefined;
  readonly customEmojiPlaceholder?: string | undefined;
  readonly customEmojiPosition?: "top" | "bottom" | undefined;
  readonly scrollContainerClassName?: string | undefined;
  readonly scrollHeightClassName?: string | undefined;
  readonly onCustomEmojiKeyDown?: ((event: KeyboardEvent<HTMLInputElement>) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const resolvedLabel =
    customEmojiLabel === undefined ? <T>Or paste any emoji</T> : customEmojiLabel;

  const customEmojiField = (
    <div>
      {resolvedLabel !== null ? <PickerSectionLabel>{resolvedLabel}</PickerSectionLabel> : null}
      <Input
        {...(inputSize === undefined ? {} : { size: inputSize })}
        value={customEmoji}
        aria-label={gt`Custom emoji`}
        placeholder={customEmojiPlaceholder ?? gt`Paste an emoji`}
        aria-invalid={customEmoji.trim() !== "" && firstEmoji(customEmoji) === null}
        autoComplete="off"
        onChange={(event) => onCustomEmojiChange(event.currentTarget.value)}
        {...(onCustomEmojiKeyDown === undefined ? {} : { onKeyDown: onCustomEmojiKeyDown })}
      />
    </div>
  );

  const emojiGrid = (
    <div className={scrollContainerClassName}>
      <div className={scrollHeightClassName}>
        <ScrollArea scrollFade>
          <div className="space-y-3 p-0.5">
            {PROJECT_EMOJI_CATEGORIES.map((category) => {
              const categoryLabel = resolveMessage(m, category.label);
              return (
                <section key={category.emojis[0]?.emoji} aria-label={categoryLabel}>
                  <PickerSectionLabel>{categoryLabel}</PickerSectionLabel>
                  <div className={ICON_PICKER_GRID_CLASS_NAME}>
                    {category.emojis.map((option) => (
                      <button
                        key={option.emoji}
                        type="button"
                        aria-label={resolveMessage(m, option.label)}
                        aria-pressed={selectedEmoji === option.emoji}
                        className={cn(
                          ICON_PICKER_OPTION_CLASS_NAME,
                          emojiTextClassName,
                          selectedEmoji === option.emoji && ICON_PICKER_SELECTED_OPTION_CLASS_NAME,
                        )}
                        onClick={() => onSelectEmoji(option.emoji)}
                      >
                        {option.emoji}
                      </button>
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        </ScrollArea>
      </div>
    </div>
  );

  return (
    <div className="space-y-3">
      {customEmojiPosition === "top" ? (
        <>
          {customEmojiField}
          {emojiGrid}
        </>
      ) : (
        <>
          {emojiGrid}
          {customEmojiField}
        </>
      )}
    </div>
  );
}
