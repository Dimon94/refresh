import { deriveProjectIdentity } from "../../projectIdentity";
import { textDirection } from "~/textDirection";
import type { ProjectIconColor, ProjectIconOverride } from "@t3tools/contracts";
import { formatPluginIconLabel } from "@t3tools/shared/pluginIcon";
import { T, useGT, useMessages } from "gt-react";
import { useState, type KeyboardEvent, type ReactNode } from "react";
import {
  firstEmoji,
  isValidProjectMonogram,
  PROJECT_EMOJIS,
  PROJECT_ICON_COLORS,
  projectIconColorClassName,
} from "../../projectIconOptions";
import { cn } from "~/lib/utils";
import {
  EmojiIconPickerPanel,
  LucideIconPickerPanel,
  PickerSectionLabel,
} from "../iconPicker/IconPickerPanels";
import { ProjectIconGlyph } from "../ProjectFavicon";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

const DEFAULT_ICON = "folder-code";

export interface ProjectIconDraft {
  readonly mode: ProjectIconOverride["kind"];
  readonly iconName: string;
  readonly color: ProjectIconColor;
  readonly letters: string;
  readonly emoji: string;
}

export function initialProjectIconDraft(
  current: ProjectIconOverride | null | undefined,
  name: string,
): ProjectIconDraft {
  const automatic = deriveProjectIdentity(name);
  return {
    mode: current?.kind ?? "lucide",
    iconName: current?.kind === "lucide" ? current.name : DEFAULT_ICON,
    color: current && current.kind !== "emoji" ? current.color : automatic.color,
    letters: current?.kind === "monogram" ? current.text : automatic.monogram,
    emoji: current?.kind === "emoji" ? current.emoji : "💻",
  };
}

/** Null when the monogram letters or the emoji are not valid yet. */
export function projectIconFromDraft(draft: ProjectIconDraft): ProjectIconOverride | null {
  if (draft.mode === "lucide") return { kind: "lucide", name: draft.iconName, color: draft.color };
  if (draft.mode === "emoji") {
    const emoji = firstEmoji(draft.emoji);
    return emoji ? { kind: "emoji", emoji } : null;
  }
  const text = draft.letters.normalize("NFKC").trim().toUpperCase();
  return isValidProjectMonogram(text) ? { kind: "monogram", text, color: draft.color } : null;
}

/**
 * The icon, emoji, and monogram picker. It is controlled, so a dialog can embed it and save the
 * draft with its other fields; `preview` shows the result where it will render. `onEnter` runs on
 * Enter in the letters and custom emoji fields, for hosts that are not a form.
 */
export function ProjectIconPicker({
  draft,
  savedIcon,
  onDraftChange,
  preview,
  onEnter,
}: {
  readonly draft: ProjectIconDraft;
  readonly savedIcon: string | null;
  readonly onDraftChange: (draft: ProjectIconDraft) => void;
  readonly preview: ReactNode;
  readonly onEnter?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  // Emptying the custom emoji box falls back to the grid pick.
  const [pickedEmoji, setPickedEmoji] = useState(() =>
    PROJECT_EMOJIS.some((option) => option.emoji === draft.emoji) ? draft.emoji : "",
  );
  const [customEmoji, setCustomEmoji] = useState(() =>
    PROJECT_EMOJIS.some((option) => option.emoji === draft.emoji) ? "" : draft.emoji,
  );
  const validMonogram = isValidProjectMonogram(
    draft.letters.normalize("NFKC").trim().toUpperCase(),
  );
  const enterKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (
      !onEnter ||
      event.key !== "Enter" ||
      event.repeat ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    )
      return;
    event.preventDefault();
    onEnter();
  };
  return (
    <div className="space-y-4">
      {preview}
      <ToggleGroup
        aria-label={gt`Icon type`}
        variant="segmented"
        className="w-full *:flex-1"
        value={[draft.mode]}
        onValueChange={(next) => {
          const mode = next[0];
          if (mode === "lucide" || mode === "emoji" || mode === "monogram") {
            onDraftChange({ ...draft, mode });
          }
        }}
      >
        <Toggle value="lucide">
          <T>Icons</T>
        </Toggle>
        <Toggle value="emoji">
          <T>Emoji</T>
        </Toggle>
        <Toggle value="monogram">
          <T>Monogram</T>
        </Toggle>
      </ToggleGroup>

      {draft.mode !== "emoji" ? (
        <div>
          <PickerSectionLabel>
            <T>Color</T>
          </PickerSectionLabel>
          <div className="flex flex-wrap" role="group" aria-label={gt`Icon color`}>
            {PROJECT_ICON_COLORS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-label={m(option.label)}
                aria-pressed={draft.color === option.value}
                className="flex size-6 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => onDraftChange({ ...draft, color: option.value })}
              >
                <span
                  className={cn(
                    "size-3.5 rounded-full",
                    option.swatchClassName,
                    draft.color === option.value &&
                      "ring-2 ring-foreground/80 ring-offset-2 ring-offset-popover",
                  )}
                />
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {draft.mode === "lucide" ? (
        <LucideIconPickerPanel
          selected={draft.iconName}
          currentIcons={[draft.iconName, savedIcon]}
          selectedClassName={projectIconColorClassName(draft.color)}
          onSelect={(iconName) => onDraftChange({ ...draft, iconName })}
        />
      ) : draft.mode === "emoji" ? (
        <EmojiIconPickerPanel
          selectedEmoji={draft.emoji}
          customEmoji={customEmoji}
          onSelectEmoji={(emoji) => {
            setCustomEmoji("");
            setPickedEmoji(emoji);
            onDraftChange({ ...draft, emoji });
          }}
          onCustomEmojiChange={(value) => {
            setCustomEmoji(value);
            onDraftChange({
              ...draft,
              emoji: value.trim() ? (firstEmoji(value) ?? value) : pickedEmoji,
            });
          }}
          onCustomEmojiKeyDown={enterKeyDown}
        />
      ) : (
        <div className="space-y-1.5">
          <label
            htmlFor="project-monogram"
            className="block text-xs font-medium text-muted-foreground"
          >
            <T>Letters</T>
          </label>
          <Input
            id="project-monogram"
            value={draft.letters}
            className="w-28"
            onChange={(event) => onDraftChange({ ...draft, letters: event.currentTarget.value })}
            onKeyDown={enterKeyDown}
            aria-describedby="project-monogram-hint"
            aria-invalid={!validMonogram}
            autoComplete="off"
          />
          <p
            id="project-monogram-hint"
            className={cn(
              "text-xs",
              validMonogram ? "text-muted-foreground" : "text-destructive-foreground",
            )}
          >
            <T>One or two letters or numbers.</T>
          </p>
        </div>
      )}
    </div>
  );
}

export function ProjectIconPickerDialog({
  current,
  projectName,
  open,
  onOpenChange,
  onSelect,
}: {
  readonly current: ProjectIconOverride | null;
  readonly projectName: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSelect: (icon: ProjectIconOverride) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="w-full sm:w-[32rem]">
        {/* The popup mounts per open, so the draft below starts from `current` each time. */}
        <ProjectIconPickerBody
          current={current}
          projectName={projectName}
          onClose={() => onOpenChange(false)}
          onSelect={onSelect}
        />
      </DialogPopup>
    </Dialog>
  );
}

function ProjectIconPickerBody({
  current,
  projectName,
  onClose,
  onSelect,
}: {
  readonly current: ProjectIconOverride | null;
  readonly projectName: string;
  readonly onClose: () => void;
  readonly onSelect: (icon: ProjectIconOverride) => void;
}) {
  const gt = useGT();
  const [draft, setDraft] = useState(() => initialProjectIconDraft(current, projectName));
  const icon = projectIconFromDraft(draft);
  const shown = icon ?? {
    kind: "monogram",
    text: deriveProjectIdentity(projectName).monogram,
    color: draft.color,
  };
  const save = () => {
    if (!icon) return;
    onSelect(icon);
    onClose();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Choose project icon</T>
        </DialogTitle>
        <DialogDescription>
          <T>Choose an icon, emoji, or monogram.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <ProjectIconPicker
          draft={draft}
          savedIcon={current?.kind === "lucide" ? current.name : null}
          onDraftChange={setDraft}
          onEnter={save}
          preview={
            <div className="flex items-center gap-3 rounded-xl border bg-muted/40 p-3">
              <span className="flex size-11 shrink-0 items-center justify-center rounded-lg border bg-background">
                <ProjectIconGlyph
                  icon={shown}
                  className={shown.kind === "monogram" ? "size-8" : "size-6"}
                />
              </span>
              <div className="min-w-0">
                <div className="truncate text-sm font-medium" dir={textDirection(projectName)}>
                  {projectName}
                </div>
                <div className="truncate text-xs text-muted-foreground">
                  {shown.kind === "lucide"
                    ? formatPluginIconLabel(shown.name)
                    : shown.kind === "emoji"
                      ? gt`Emoji`
                      : gt`Monogram`}
                </div>
              </div>
            </div>
          }
        />
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>
          <T>Cancel</T>
        </Button>
        <Button onClick={save} disabled={!icon}>
          <T>Save icon</T>
        </Button>
      </DialogFooter>
    </>
  );
}
