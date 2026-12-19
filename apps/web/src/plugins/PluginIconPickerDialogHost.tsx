import { lazy, Suspense } from "react";

import type { PluginIconPickerTarget } from "./PluginIconPickerDialog";

const LazyPluginIconPickerDialog = lazy(() =>
  import("./PluginIconPickerDialog").then((mod) => ({ default: mod.PluginIconPickerDialog })),
);

export function PluginIconPickerDialogHost({
  pluginId,
  plugins,
  onClose,
}: {
  readonly pluginId: string | null;
  readonly plugins: ReadonlyArray<PluginIconPickerTarget>;
  readonly onClose: () => void;
}) {
  const editingPlugin =
    pluginId === null ? undefined : plugins.find((plugin) => plugin.pluginId === pluginId);

  if (editingPlugin === undefined) return null;

  return (
    <Suspense fallback={null}>
      <LazyPluginIconPickerDialog plugin={editingPlugin} onClose={onClose} />
    </Suspense>
  );
}
