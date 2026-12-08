import { PluginNotImplementedError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Argument, Command, Flag } from "effect/cli";
import { baseDirFlag } from "./config.ts";

const addCommand = Command.make("add", {
  spec: Argument.String("spec").pipe(
    Argument.withDescription("Plugin package spec, local path, tarball, or GitHub repo."),
  ),
  link: Flag.Boolean("link").pipe(
    Flag.withDescription("Link a local plugin directory instead of copying."),
    Flag.withDefault(false),
  ),
  acceptRisk: Flag.Boolean("accept-risk").pipe(
    Flag.withDescription("Allow installing a plugin outside the declared engines.refresh range."),
    Flag.withDefault(false),
  ),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Install a Refresh plugin."),
  Command.withHandler(() =>
    Effect.fail(new PluginNotImplementedError({ operation: "cli.plugin.add" })),
  ),
);

const removeCommand = Command.make("remove", {
  id: Argument.String("id").pipe(Argument.withDescription("Plugin identifier to uninstall.")),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Uninstall a Refresh plugin while preserving its data directory."),
  Command.withHandler(() =>
    Effect.fail(new PluginNotImplementedError({ operation: "cli.plugin.remove" })),
  ),
);

const listCommand = Command.make("list", {
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("List installed Refresh plugins and their status."),
  Command.withHandler(() =>
    Effect.fail(new PluginNotImplementedError({ operation: "cli.plugin.list" })),
  ),
);

const enableCommand = Command.make("enable", {
  id: Argument.String("id").pipe(Argument.withDescription("Plugin identifier to enable.")),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Enable a disabled or safe-mode-disabled Refresh plugin."),
  Command.withHandler(() =>
    Effect.fail(new PluginNotImplementedError({ operation: "cli.plugin.enable" })),
  ),
);

const disableCommand = Command.make("disable", {
  id: Argument.String("id").pipe(Argument.withDescription("Plugin identifier to disable.")),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Disable an enabled Refresh plugin."),
  Command.withHandler(() =>
    Effect.fail(new PluginNotImplementedError({ operation: "cli.plugin.disable" })),
  ),
);

export const pluginCommand = Command.make("plugin").pipe(
  Command.withDescription("Manage Refresh plugins."),
  Command.withSubcommands([addCommand, removeCommand, listCommand, enableCommand, disableCommand]),
);
