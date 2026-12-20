[package]
name = "monorepo"
edition = "v0.13.3"
version = "0.1.0"

[dependencies]
ael = { path = ".gen/ael" }
packs = { path = ".gen/packs" }

[ael]
ignore = [
  ".agents/**",
  ".repos/**",
  ".coderabbit.config.ts",
  ".pnpmfile.cjs",
  "vite.config.ts",
  "vite.i18n-audit.config.ts",
  "apps/*/vite.config.ts",
  "packages/*/vite.config.ts",
  "apps/marketing/src/env.d.ts",
  "apps/mobile-nitro/src/features/browser/previewStream.generated.d.ts",
  "apps/mobile-nitro/src/features/devices/deviceStream.generated.d.ts",
  "apps/mobile-nitro/src/nitro-modules.d.ts",
  "apps/mobile/assets.d.ts",
  "apps/mobile/modules/*/Vendor/**",
  "apps/mobile/src/components/ui/AppSymbol.tabler.d.ts",
  "apps/mobile/src/types/mobile-device-stream.d.ts",
  "apps/mobile/src/types/mobile-preview-stream.d.ts",
  "apps/mobile/src/types/mobile-third-party-licenses.d.ts",
  "apps/mobile/uniwind-types.d.ts",
  "apps/server/integration/fixtures/**",
  "apps/server/src/orchestration-v2/testkit/fixtures/**",
  "apps/server/src/plugins/fixtures/**",
  "apps/web/src/markdown/wordsWasm.d.ts",
  "apps/web/src/vite-env.d.ts",
  "evals/workflow-authoring/fixtures/**",
  "infra/task-cache/types/upstream.d.ts",
  "native/libghostty-vt/**",
  "packages/effect-acp/src/_generated/**",
  "packages/effect-codex-app-server/src/_generated/**",
  "scripts/fixtures/**",
]
