import { T, useGT } from "gt-react";
import { FolderOpenIcon, Loader2Icon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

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
import { Input } from "../components/ui/input";
import { Switch } from "../components/ui/switch";
import { ensureLocalApi } from "../localApi";
import { installPluginFromSpec, isPluginInstallError } from "./pluginHostStore";

export function PluginInstallDialog({ onClose }: { readonly onClose: () => void }) {
  const gt = useGT();
  const [spec, setSpec] = useState("");
  const [link, setLink] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [compatibilityWarning, setCompatibilityWarning] = useState<string | null>(null);

  const canBrowseFolder =
    typeof window !== "undefined" && typeof window.desktopBridge?.pickFolder === "function";
  const trimmedSpec = spec.trim();

  async function handleBrowseFolder() {
    if (submitting || !canBrowseFolder) return;
    try {
      const picked = await ensureLocalApi().dialogs.pickFolder();
      if (picked && picked.trim().length > 0) {
        setSpec(picked.trim());
        setErrorMessage(null);
        setCompatibilityWarning(null);
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  async function submit(acceptRisk: boolean) {
    if (submitting || trimmedSpec.length === 0) return;
    setSubmitting(true);
    setErrorMessage(null);
    if (!acceptRisk) {
      setCompatibilityWarning(null);
    }
    try {
      await installPluginFromSpec({
        spec: trimmedSpec,
        ...(link ? { link: true } : {}),
        ...(acceptRisk ? { acceptRisk: true } : {}),
      });
      onClose();
    } catch (error) {
      if (isPluginInstallError(error) && error.incompatible) {
        setCompatibilityWarning(error.message);
      } else {
        setCompatibilityWarning(null);
        setErrorMessage(error instanceof Error ? error.message : String(error));
      }
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(false);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Install plugin</T>
            </DialogTitle>
            <DialogDescription>
              <T>Install a Refresh plugin from npm, GitHub, a tarball, or a local folder.</T>
            </DialogDescription>
          </DialogHeader>

          <DialogPanel>
            <div className="space-y-4">
              <div className="space-y-1.5">
                <label
                  htmlFor="plugin-install-spec"
                  className="text-xs font-medium text-foreground"
                >
                  <T>Plugin source</T>
                </label>
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <Input
                      id="plugin-install-spec"
                      type="text"
                      autoFocus
                      disabled={submitting}
                      value={spec}
                      placeholder={gt`e.g. @scope/plugin, owner/repo, or /path/to/plugin`}
                      onChange={(event) => {
                        setSpec(event.currentTarget.value);
                        setErrorMessage(null);
                        setCompatibilityWarning(null);
                      }}
                    />
                  </div>
                  {canBrowseFolder ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={submitting}
                      onClick={() => void handleBrowseFolder()}
                    >
                      <FolderOpenIcon aria-hidden className="size-3.5" />
                      <T>Browse folder</T>
                    </Button>
                  ) : null}
                </div>
                <p className="text-2xs text-muted-foreground">
                  <T>
                    Supports npm package specs, GitHub owner/repo slugs, .tgz tarballs, or local
                    directories.
                  </T>
                </p>
              </div>

              <div className="flex items-center justify-between gap-3 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor="plugin-install-link"
                    className="text-xs font-medium text-foreground"
                  >
                    <T>Link local directory</T>
                  </label>
                  <p className="mt-0.5 text-2xs text-muted-foreground">
                    <T>Symlink a local plugin folder so edits apply without reinstalling.</T>
                  </p>
                </div>
                <Switch
                  id="plugin-install-link"
                  size="sm"
                  checked={link}
                  disabled={submitting}
                  onCheckedChange={(checked) => {
                    setLink(Boolean(checked));
                    setErrorMessage(null);
                    setCompatibilityWarning(null);
                  }}
                  aria-label={gt`Link local directory`}
                />
              </div>

              {submitting ? (
                <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2Icon aria-hidden className="size-3.5 animate-spin" />
                  <T>Staging plugin and installing dependencies…</T>
                </p>
              ) : null}

              {compatibilityWarning !== null ? (
                <div
                  role="alert"
                  data-plugin-install-incompatible="true"
                  className="rounded-lg border border-warning/30 bg-warning/8 px-3 py-2.5 text-xs text-warning-foreground"
                >
                  <div className="flex items-start gap-2">
                    <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="font-medium">
                        <T>Incompatible Refresh host version</T>
                      </p>
                      <p className="wrap-anywhere text-warning-foreground/90">
                        {compatibilityWarning}
                      </p>
                      <p className="text-warning-foreground/80">
                        <T>Installing anyway may cause the plugin to fail or enter safe mode.</T>
                      </p>
                    </div>
                  </div>
                </div>
              ) : null}

              {errorMessage !== null ? (
                <div
                  role="alert"
                  data-plugin-install-error="true"
                  className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive-foreground"
                >
                  <p className="font-medium">
                    <T>Could not install plugin</T>
                  </p>
                  <p className="mt-1 wrap-anywhere text-destructive-foreground/90">
                    {errorMessage}
                  </p>
                </div>
              ) : null}
            </div>
          </DialogPanel>

          <DialogFooter>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={submitting}
              onClick={onClose}
            >
              <T>Cancel</T>
            </Button>
            {compatibilityWarning !== null ? (
              <Button
                type="button"
                size="sm"
                disabled={submitting || trimmedSpec.length === 0}
                onClick={() => void submit(true)}
              >
                {submitting ? <T>Installing…</T> : <T>Install anyway</T>}
              </Button>
            ) : (
              <Button type="submit" size="sm" disabled={submitting || trimmedSpec.length === 0}>
                {submitting ? <T>Installing…</T> : <T>Install</T>}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
