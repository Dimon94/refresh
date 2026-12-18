import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { messagesFor } from "../i18n";
import { LOCALES } from "../i18n/locales";

const layoutSource = NodeFS.readFileSync(
  NodePath.join(import.meta.dirname, "Layout.astro"),
  "utf8",
);

it("language switcher summary accessible name starts with visible locale name and keeps language context", () => {
  const triggerMatch = layoutSource.match(
    /<summary\s+class="nav-lang-trigger"\s+aria-label=\{(`[^`]+`)\}>/,
  );
  expect(triggerMatch).not.toBeNull();
  const ariaLabelExpr = triggerMatch![1]!;
  expect(ariaLabelExpr).toMatch(/^`\$\{currentLocale\.name\}[^`]*\$\{t\.language\}`$/);

  // `.nav-lang-current` hides below 820px, so keeping the composite aria-label on <summary>
  // preserves both the locale name and language context across desktop and mobile viewports.
  expect(layoutSource).toMatch(/@media\s*\(max-width:\s*820px\)[\s\S]*\.nav-lang-current/);

  for (const entry of LOCALES) {
    const t = messagesFor(entry.code).layout;
    const accessibleName = `${entry.name} · ${t.language}`;
    expect(accessibleName.startsWith(entry.name)).toBe(true);
    expect(accessibleName.includes(t.language)).toBe(true);
    expect(entry.name.trim().length).toBeGreaterThan(0);
    expect(t.language.trim().length).toBeGreaterThan(0);
  }
});
