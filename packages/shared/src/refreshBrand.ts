export const REFRESH_PRODUCT_NAME = "Refresh";
export const REFRESH_DESKTOP_APP_ID = "app.refresh-agents.desktop";
export const REFRESH_DESKTOP_DEV_APP_ID = "app.refresh-agents.desktop.dev";
export const REFRESH_DESKTOP_USER_DATA_DIR = "refresh-agents";
export const REFRESH_DESKTOP_DEV_USER_DATA_DIR = "refresh-agents-dev";
export const REFRESH_DESKTOP_SCHEME = "refresh";
export const REFRESH_DESKTOP_DEV_SCHEME = "refresh-dev";
export const REFRESH_CLI_NAME = "refresh";
export const REFRESH_RELEASES_PAGE_URL = "https://github.com/Dimon94/refresh/releases";
export const cliLauncherNames = (platform: NodeJS.Platform): readonly string[] =>
  platform === "win32" ? [`${REFRESH_CLI_NAME}.cmd`, "t3.cmd"] : [REFRESH_CLI_NAME, "t3"];
export const REFRESH_DESKTOP_PLUGIN_MODULE_PATH = "/__refresh/plugin-modules";
export const REFRESH_DESKTOP_PLUGIN_MODULE_HEADER = "x-refresh-plugin-module";
