import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-aria-label-text-override", {
  filename: "fixture.tsx",
});

describe("t3code/no-aria-label-text-override", () => {
  rule.valid(
    "allows aria-label on icon-only button",
    `const el = <button type="button" aria-label={m(botsMessages.dockOpenRoster)}><SearchIcon className="size-3" /></button>;`,
  );

  rule.valid(
    "allows aria-label on icon-only render prop button",
    `const el = (
      <TooltipTrigger render={<button type="button" aria-label={m(botsMessages.dockOpenRoster)} />}>
        <SearchIcon className="size-3" />
      </TooltipTrigger>
    );`,
  );

  rule.valid(
    "allows aria-label that includes the rendered text variable",
    `const el = (
      <button type="button" aria-label={\`+\${projection.running.overflowCount} · \${m(botsMessages.dockOpenRoster)}\`}>
        +{projection.running.overflowCount}
      </button>
    );`,
  );

  rule.valid(
    "allows render prop button whose aria-label includes the rendered bot name",
    `const el = (
      <MenuTrigger render={<button type="button" aria-label={\`\${bot.name} · \${m(botsMessages.botActions)}\`} />}>
        <BotAvatar />
        <span>{bot.name}</span>
      </MenuTrigger>
    );`,
  );

  rule.valid(
    "allows Switch associated with visible label via aria-labelledby",
    `const el = (
      <label>
        <Switch aria-labelledby={statusLabelId} checked={enabled} />
        <span id={statusLabelId}>{m(enabled ? botsMessages.enabled : botsMessages.disabled)}</span>
      </label>
    );`,
  );

  rule.valid(
    "allows static aria-label that includes the static visible label text",
    `const el = <a href="/home" aria-label="Refresh home">Refresh</a>;`,
  );

  rule.valid(
    "allows aria-label on button with only punctuation symbol",
    `const el = <button type="button" aria-label="Close dialog">×</button>;`,
  );

  rule.valid(
    "allows aria-label on emoji-only button",
    `const el = <button type="button" aria-label={m(option.label)}>{option.emoji}</button>;`,
  );

  rule.valid(
    "ignores non-interactive elements with aria-label and text children",
    `const el = <div aria-label={m(botsMessages.dockAriaLabel)}><span>Status</span></div>;`,
  );

  rule.invalid(
    "reports message-call aria-label overriding visible overflow count on button",
    `const el = (
      <button type="button" aria-label={m(botsMessages.dockOpenRoster)}>
        +{projection.running.overflowCount}
      </button>
    );`,
    (output) => {
      assert.match(output, /WCAG 2\.2 SC 2\.5\.3/);
    },
  );

  rule.invalid(
    "reports message-call aria-label on Base UI render prop button with visible text",
    `const el = (
      <MenuTrigger render={<button type="button" aria-label={m(botsMessages.botActions)} />}>
        <BotAvatar />
        <span className="truncate">{bot.name}</span>
      </MenuTrigger>
    );`,
    (output) => {
      assert.match(output, /WCAG 2\.2 SC 2\.5\.3/);
    },
  );

  rule.invalid(
    "reports static message-call aria-label on Switch inside a labeled container",
    `const el = (
      <label>
        <Switch aria-label={m(botsMessages.enabled)} checked={enabled} />
        {m(enabled ? botsMessages.enabled : botsMessages.disabled)}
      </label>
    );`,
    (output) => {
      assert.match(output, /WCAG 2\.2 SC 2\.5\.3/);
    },
  );

  rule.invalid(
    "reports static aria-label overriding visible text on anchor",
    `const el = <a href="/docs" aria-label="Documentation">Read the guide</a>;`,
    (output) => {
      assert.match(output, /WCAG 2\.2 SC 2\.5\.3/);
    },
  );

  rule.invalid(
    "reports message-call aria-label overriding visible text on summary",
    `const el = <summary aria-label={m(messages.language)}><span>{currentLocale.name}</span></summary>;`,
    (output) => {
      assert.match(output, /WCAG 2\.2 SC 2\.5\.3/);
    },
  );
});
