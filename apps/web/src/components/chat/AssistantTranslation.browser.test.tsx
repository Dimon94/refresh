import { MessageId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import type { ChatMessage } from "../../types";
import { AssistantTranslationPanel } from "./AssistantTranslation";
import { messageTranslationStore } from "./messageTranslationStore";
import { TimelineRowCtx, type TimelineRowSharedState } from "./timelineRowContext";

const ROUTE_THREAD_KEY = "env-1:thread-1";
const MESSAGE_ID = MessageId.make("msg-1");
const MESSAGE_KEY = `${ROUTE_THREAD_KEY}:${MESSAGE_ID}`;

const MESSAGE: ChatMessage = {
  id: MESSAGE_ID,
  role: "assistant",
  text: "Hello world",
  runId: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  streaming: false,
};

const TIMELINE_ROW_CTX = {
  routeThreadKey: ROUTE_THREAD_KEY,
  threadRef: null,
  markdownCwd: undefined,
} as unknown as TimelineRowSharedState;

function setup() {
  messageTranslationStore.clear();
  return {
    [Symbol.dispose]() {
      messageTranslationStore.clear();
    },
  };
}

function renderPanel() {
  return render(
    <TimelineRowCtx value={TIMELINE_ROW_CTX}>
      <AssistantTranslationPanel message={MESSAGE} />
    </TimelineRowCtx>,
  );
}

describe("AssistantTranslationPanel", () => {
  it("sets lang on the translated body container while omitting lang on the header", async () => {
    using _cleanup = setup();
    const requestId = messageTranslationStore.begin(MESSAGE_KEY, "k1", "简体中文");
    messageTranslationStore.resolve(MESSAGE_KEY, requestId, "k1", "简体中文", "你好，世界");

    await using screen = await renderPanel();

    const panel = screen.container.querySelector<HTMLElement>(
      `[data-assistant-translation="${MESSAGE_ID}"]`,
    );
    expect(panel).not.toBeNull();
    expect(panel?.hasAttribute("lang")).toBe(false);

    const header = panel?.firstElementChild as HTMLElement | null;
    expect(header?.textContent).toContain("Translated");
    expect(header?.textContent).toContain("简体中文");
    expect(header?.hasAttribute("lang")).toBe(false);
    expect(header?.querySelector("[lang]")).toBeNull();

    const translatedBody = panel?.querySelector<HTMLElement>('[lang="zh-Hans"]');
    expect(translatedBody).not.toBeNull();
    expect(translatedBody?.textContent).toContain("你好，世界");
    expect(panel?.querySelectorAll("[lang]").length).toBe(1);
  });

  it("omits lang on the translated body when targetLanguage is unmapped free text", async () => {
    using _cleanup = setup();
    const requestId = messageTranslationStore.begin(MESSAGE_KEY, "k2", "Pirate English");
    messageTranslationStore.resolve(MESSAGE_KEY, requestId, "k2", "Pirate English", "Ahoy, matey!");

    await using screen = await renderPanel();

    const panel = screen.container.querySelector<HTMLElement>(
      `[data-assistant-translation="${MESSAGE_ID}"]`,
    );
    expect(panel).not.toBeNull();
    expect(panel?.textContent).toContain("Ahoy, matey!");
    expect(panel?.querySelector("[lang]")).toBeNull();
  });

  it("omits lang on error alerts", async () => {
    using _cleanup = setup();
    const requestId = messageTranslationStore.begin(MESSAGE_KEY, "k3", "简体中文");
    messageTranslationStore.reject(MESSAGE_KEY, requestId, "k3", "简体中文", "Request failed");

    await using screen = await renderPanel();

    const panel = screen.container.querySelector<HTMLElement>(
      `[data-assistant-translation="${MESSAGE_ID}"]`,
    );
    const alert = panel?.querySelector<HTMLElement>('[role="alert"]');
    expect(alert?.textContent).toContain("Request failed");
    expect(alert?.hasAttribute("lang")).toBe(false);
    expect(panel?.querySelector("[lang]")).toBeNull();
  });
});
