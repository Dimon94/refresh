import { RegistryContext } from "@effect/atom-react";
import {
  BotGroupId,
  BotGroupMessageId,
  BotGroupTurnId,
  BotId,
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  botGroupThreadId,
  type Bot,
  type BotGroup,
  type BotGroupSnapshot,
  type BotRun,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { SidebarProvider } from "../components/ui/sidebar";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadShells } from "../state/threads";
import { makeThreadFixture } from "../test-fixtures";
import { BotGroupWorkbench } from "./BotGroupWorkbench";
import { botEnvironment } from "./state";

const env = EnvironmentId.make("local");
const groupId = BotGroupId.make("group-a11y");
const now = IsoDateTime.make("2026-12-16T01:00:00.000Z");

function makeBot(id: string, name: string): Bot {
  return {
    id: BotId.make(id),
    name,
    avatar: {
      shape: "circle",
      color: "blue",
      eyes: "dot",
    },
    homeProjectId: ProjectId.make("project-test"),
    conversationThreadId: null,
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
    },
    credentialRefs: [],
    allowedTopics: [],
    schedules: [],
    source: { kind: "manual" },
    status: "enabled",
    createdBy: { kind: "user" },
  };
}

function setup(
  options: {
    group?: Partial<BotGroup>;
    shells?: ReadonlyArray<EnvironmentThreadShell>;
  } = {},
) {
  vi.restoreAllMocks();

  const alpha = makeBot("bot-alpha", "Alpha");
  const beta = makeBot("bot-beta", "Beta");
  const bots: ReadonlyArray<Bot> = [alpha, beta];

  const group: BotGroup = {
    id: groupId,
    name: "Release War Room",
    epoch: 1,
    status: "active",
    memberBotIds: [alpha.id, beta.id],
    members: [
      { botId: alpha.id, threadId: null, joinedAt: now },
      { botId: beta.id, threadId: null, joinedAt: now },
    ],
    activeTurn: null,
    pendingQueue: [],
    createdAt: now,
    updatedAt: now,
    ...options.group,
  };

  const snapshot: BotGroupSnapshot = {
    group,
    messages: [],
  };

  vi.spyOn(botEnvironment.groups, "room").mockReturnValue(
    Atom.make(AsyncResult.success<BotGroupSnapshot | null>(snapshot)),
  );
  vi.spyOn(botEnvironment.groups.clearContext, "permissionAtom").mockReturnValue(Atom.make(true));
  vi.spyOn(botEnvironment.groups.update, "permissionAtom").mockReturnValue(Atom.make(true));
  vi.spyOn(botEnvironment, "list").mockReturnValue(Atom.make(AsyncResult.success(bots)));
  vi.spyOn(botEnvironment, "runningRuns").mockReturnValue(
    Atom.make<AsyncResult.AsyncResult<ReadonlyArray<BotRun>>>(AsyncResult.success([])),
  );

  const registry = AtomRegistry.make({
    initialValues: [[environmentThreadShells.quietThreadShellsAtom, options.shells ?? []]],
  });
  onTestFinished(() => registry.dispose());

  return {
    alpha,
    beta,
    ui: (
      <RegistryContext value={registry}>
        <SidebarProvider>
          <BotGroupWorkbench environmentId={env} groupId={groupId} />
        </SidebarProvider>
      </RegistryContext>
    ),
  };
}

it("exposes combobox ARIA attributes, updates active descendant on Arrow keys, and inserts mentions once via Enter or click", async () => {
  const { ui } = setup();
  await using screen = await render(ui);

  const combobox = screen.getByRole("combobox", { name: "Message room" });
  await expect.element(combobox).toBeVisible();
  await expect.element(combobox).toHaveAttribute("aria-autocomplete", "list");
  await expect.element(combobox).toHaveAttribute("aria-expanded", "false");
  expect(combobox.element().getAttribute("aria-controls")).toBeNull();
  expect(combobox.element().getAttribute("aria-activedescendant")).toBeNull();

  await userEvent.click(combobox);
  await userEvent.type(combobox, "@");

  const listbox = screen.getByRole("listbox", { name: "Queue Bot replies in mention order" });
  await expect.element(listbox).toBeVisible();
  const listboxId = listbox.element().id;
  expect(listboxId).toBeTruthy();

  await expect.element(combobox).toHaveAttribute("aria-expanded", "true");
  await expect.element(combobox).toHaveAttribute("aria-controls", listboxId);

  const optionEls = Array.from(
    screen.container.querySelectorAll<HTMLButtonElement>('[role="option"]'),
  );
  expect(optionEls).toHaveLength(3);
  for (const optionEl of optionEls) {
    expect(optionEl.id).toBeTruthy();
    expect(optionEl.tabIndex).toBe(-1);
  }

  await expect.element(combobox).toHaveAttribute("aria-activedescendant", optionEls[0]!.id);
  expect(optionEls[0]!.getAttribute("aria-selected")).toBe("true");
  expect(optionEls[1]!.getAttribute("aria-selected")).toBe("false");

  await userEvent.keyboard("{ArrowDown}");
  await expect.element(combobox).toHaveAttribute("aria-activedescendant", optionEls[1]!.id);
  expect(optionEls[1]!.getAttribute("aria-selected")).toBe("true");

  await userEvent.keyboard("{ArrowUp}");
  await expect.element(combobox).toHaveAttribute("aria-activedescendant", optionEls[0]!.id);

  // Typing a non-matching query clears active descendant and collapses expanded state.
  await userEvent.type(combobox, "zzz");
  await expect.element(combobox).toHaveAttribute("aria-expanded", "false");
  expect(combobox.element().getAttribute("aria-activedescendant")).toBeNull();
  expect(combobox.element().getAttribute("aria-controls")).toBeNull();

  // Select first option via Enter.
  await userEvent.keyboard("{Backspace}{Backspace}{Backspace}{Enter}");
  await expect.element(combobox).toHaveValue("@Alpha ");
  await expect.element(combobox).toHaveAttribute("aria-expanded", "false");

  // Select second option via click and verify it inserts only once.
  await userEvent.type(combobox, "@");
  const betaOption = screen.getByRole("option", { name: "@Beta" });
  await expect.element(betaOption).toBeVisible();
  await userEvent.click(betaOption);
  await expect.element(combobox).toHaveValue("@Alpha @Beta ");
  await expect.element(combobox).toHaveAttribute("aria-expanded", "false");
});

it("labels the details close button distinctly, restores focus on Escape, and preserves details when Escape closes a nested dialog", async () => {
  const { ui } = setup();
  await using screen = await render(ui);

  const toggle = screen.getByRole("button", { name: "Conversation info" });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  expect(toggle.element().getAttribute("aria-controls")).toBeNull();

  await userEvent.click(toggle);
  await expect.element(toggle).toHaveAttribute("aria-expanded", "true");

  const detailsAside = screen.container.querySelector("aside");
  expect(detailsAside).not.toBeNull();
  expect(detailsAside!.id).toBeTruthy();
  await expect.element(toggle).toHaveAttribute("aria-controls", detailsAside!.id);

  const closeButton = screen.getByRole("button", { name: "Close conversation info" });
  await expect.element(closeButton).toBeVisible();

  // Opening the nested member dialog and pressing Escape should close only the dialog.
  await userEvent.click(screen.getByRole("button", { name: /Alpha/ }));
  const memberDialog = page.getByRole("dialog");
  await expect.element(memberDialog).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(memberDialog).not.toBeInTheDocument();
  expect(screen.container.querySelector("aside")).not.toBeNull();

  // Pressing Escape inside the details aside closes it and returns focus to the toggle button.
  (closeButton.element() as HTMLElement).focus();
  await userEvent.keyboard("{Escape}");
  expect(screen.container.querySelector("aside")).toBeNull();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  expect(document.activeElement).toBe(toggle.element());
});

it("exposes live region roles on the turn queue status banner and member approval alert", async () => {
  const alphaId = BotId.make("bot-alpha");
  const betaId = BotId.make("bot-beta");
  const alphaGroupThread = ThreadId.make(botGroupThreadId(groupId, alphaId, 1));
  const waitingShell = makeThreadFixture({
    environmentId: env,
    id: alphaGroupThread,
    title: "Alpha group session",
    hasPendingApprovals: true,
    latestUserMessageAt: now,
  });

  const { ui } = setup({
    group: {
      members: [
        { botId: alphaId, threadId: alphaGroupThread, joinedAt: now },
        { botId: betaId, threadId: null, joinedAt: now },
      ],
      activeTurn: {
        id: BotGroupTurnId.make("turn-1"),
        groupId,
        botId: alphaId,
        sourceMessageId: BotGroupMessageId.make("msg-1"),
        threadId: alphaGroupThread,
        status: "running",
        position: 0,
        errorReason: null,
        createdAt: now,
        startedAt: now,
        endedAt: null,
      },
      pendingQueue: [
        {
          id: BotGroupTurnId.make("turn-2"),
          groupId,
          botId: betaId,
          sourceMessageId: BotGroupMessageId.make("msg-1"),
          threadId: null,
          status: "queued",
          position: 1,
          errorReason: null,
          createdAt: now,
          startedAt: null,
          endedAt: null,
        },
      ],
    },
    shells: [waitingShell],
  });

  await using screen = await render(ui);

  const queueBanner = screen.getByRole("status");
  await expect.element(queueBanner).toBeVisible();
  await expect.element(queueBanner).toHaveAttribute("aria-live", "polite");
  expect(queueBanner.element().hasAttribute("data-group-turn-queue")).toBe(true);

  const approvalBanner = screen.getByRole("alert");
  await expect.element(approvalBanner).toBeVisible();
  expect(approvalBanner.element().textContent).toContain("Alpha");
  expect(approvalBanner.element().textContent).toContain("Approval required");
});

it("renders RecoveryState with Retry refresh on load failure and navigation links when group is missing", async () => {
  vi.restoreAllMocks();
  const roomAtom = Atom.make<AsyncResult.AsyncResult<BotGroupSnapshot | null>>(
    AsyncResult.failure<BotGroupSnapshot | null>(Cause.die(new Error("network down"))),
  );
  const listAtom = Atom.make<AsyncResult.AsyncResult<ReadonlyArray<Bot>>>(AsyncResult.success([]));
  vi.spyOn(botEnvironment.groups, "room").mockReturnValue(roomAtom);
  vi.spyOn(botEnvironment, "list").mockReturnValue(listAtom);
  vi.spyOn(botEnvironment, "runningRuns").mockReturnValue(
    Atom.make<AsyncResult.AsyncResult<ReadonlyArray<BotRun>>>(AsyncResult.success([])),
  );
  const refreshSpy = vi.spyOn(appAtomRegistry, "refresh").mockImplementation(() => undefined);

  const registry = AtomRegistry.make({
    initialValues: [[environmentThreadShells.quietThreadShellsAtom, []]],
  });
  onTestFinished(() => registry.dispose());

  await using screen = await render(
    <RegistryContext value={registry}>
      <SidebarProvider>
        <BotGroupWorkbench environmentId={env} groupId={groupId} />
      </SidebarProvider>
    </RegistryContext>,
  );

  await expect.element(screen.getByText("Could not load group room.")).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Back to Home" })).toBeVisible();
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(refreshSpy).toHaveBeenCalledWith(roomAtom);

  registry.set(roomAtom, AsyncResult.success(null));

  await expect.element(screen.getByText("Group room not found.")).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Bot settings" })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Back to Home" })).toBeVisible();
});
