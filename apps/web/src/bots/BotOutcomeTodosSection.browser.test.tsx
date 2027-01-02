import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BotGroupId,
  BotId,
  BotRunId,
  BotUserTodoId,
  botConversationThreadId,
  botGroupThreadId,
  type Bot,
  type BotRun,
  type BotUserTodo,
} from "@t3tools/contracts/bots";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { fakeTimers, render } from "../../test/render";
import { BotOutcomeTodosPanel, BotOutcomeTodosSection } from "./BotOutcomeTodosSection";
import { botEnvironment } from "./state";

const envId = EnvironmentId.make("local");
const botId = BotId.make("bot-orbit");
const FIXED_TODAY_ISO = IsoDateTime.make("2026-12-29T15:18:00.000Z");
const FIXED_YESTERDAY_ISO = IsoDateTime.make("2026-12-28T10:30:00.000Z");
const FIXED_NOW_MS = Date.parse("2026-12-29T16:00:00.000Z");

function makeTodo(
  overrides: Omit<Partial<BotUserTodo>, "id"> & { readonly id: string },
): BotUserTodo {
  return {
    id: BotUserTodoId.make(overrides.id),
    botId,
    title: overrides.title ?? `Outcome ${overrides.id}`,
    status: overrides.status ?? "pending",
    resultSummary: overrides.resultSummary ?? null,
    dedupeKey: overrides.dedupeKey ?? null,
    originThreadId: overrides.originThreadId ?? null,
    originMessageId: overrides.originMessageId ?? null,
    linkedRunId: overrides.linkedRunId ?? null,
    linkedTaskId: overrides.linkedTaskId ?? null,
    completedBy: overrides.completedBy ?? null,
    createdAt: overrides.createdAt ?? FIXED_TODAY_ISO,
    updatedAt: overrides.updatedAt ?? FIXED_TODAY_ISO,
    completedAt: overrides.completedAt ?? null,
  };
}

function mockBotReadOnlyAtoms(options: {
  readonly todos: readonly BotUserTodo[];
  readonly history?: readonly BotUserTodo[];
  readonly bots?: readonly Bot[];
  readonly runningRuns?: readonly BotRun[];
}) {
  const todosAtom = Atom.make(AsyncResult.success<readonly BotUserTodo[]>(options.todos));
  const historyAtom = Atom.make(AsyncResult.success<readonly BotUserTodo[]>(options.history ?? []));
  const botsAtom = Atom.make(AsyncResult.success<readonly Bot[]>(options.bots ?? []));
  const runningRunsAtom = Atom.make(
    AsyncResult.success<readonly BotRun[]>(options.runningRuns ?? []),
  );
  vi.spyOn(botEnvironment.todos, "subscribe").mockReturnValue(todosAtom);
  vi.spyOn(botEnvironment.todos, "history").mockReturnValue(historyAtom);
  vi.spyOn(botEnvironment, "list").mockReturnValue(botsAtom);
  vi.spyOn(botEnvironment, "runningRuns").mockReturnValue(runningRunsAtom);
  return { todosAtom, historyAtom };
}

it("renders read-only outcomes without human mutation controls and navigates to target conversations on click", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(FIXED_NOW_MS);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const currentConversationId = botConversationThreadId(botId, 2);
  const historicalConversationId = botConversationThreadId(botId, 1);
  const delegatedThreadId = ThreadId.make("thread-worker-101");
  const projectThreadId = ThreadId.make("thread-release-notes");
  const groupId = BotGroupId.make("group-ops");
  const groupThreadId = botGroupThreadId(groupId, botId, 1);
  const archivedThreadId = ThreadId.make("thread-audit-yesterday");

  const initialTodos: BotUserTodo[] = [
    makeTodo({
      id: "todo-active",
      title: "Compare Q1 competitor pricing",
      status: "in_progress",
      resultSummary: "Auditing 4 annual plans",
      originThreadId: currentConversationId,
      linkedTaskId: `thread:${delegatedThreadId}`,
    }),
    makeTodo({
      id: "todo-waiting",
      title: "Confirm 0.9 release notes",
      status: "waiting",
      resultSummary: "Decide whether to keep Beta label",
      originThreadId: projectThreadId,
    }),
    makeTodo({
      id: "todo-carried",
      title: "Check mobile dark sidebar contrast",
      status: "pending",
      createdAt: FIXED_YESTERDAY_ISO,
      originThreadId: null,
    }),
    makeTodo({
      id: "todo-done-today",
      title: "Merge upstream v0.42",
      status: "completed",
      resultSummary: "14 commits landed, check:changed green",
      completedAt: FIXED_TODAY_ISO,
      completedBy: "bot",
      originThreadId: historicalConversationId,
    }),
    makeTodo({
      id: "todo-group",
      title: "Coordinate incident triage",
      status: "completed",
      completedAt: FIXED_TODAY_ISO,
      completedBy: "bot",
      originThreadId: groupThreadId,
    }),
    makeTodo({
      id: "todo-done-yesterday",
      title: "Yesterday archived task",
      status: "completed",
      resultSummary: "Completed yesterday",
      completedAt: FIXED_YESTERDAY_ISO,
      completedBy: "bot",
      originThreadId: archivedThreadId,
    }),
  ];

  mockBotReadOnlyAtoms({
    todos: initialTodos,
    history: [initialTodos[3]!, initialTodos[5]!],
  });

  const toggleSpy = vi.spyOn(botEnvironment.todos.toggle, "run");
  const upsertSpy = vi.spyOn(botEnvironment.todos.upsert, "run");

  const registry = AtomRegistry.make();
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <BotOutcomeTodosPanel environmentId={envId} threadId={currentConversationId} />
    </RegistryContext.Provider>,
  );
  const navigateSpy = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

  await expect.element(screen.getByText("Compare Q1 competitor pricing")).toBeVisible();
  await expect.element(screen.getByText("Confirm 0.9 release notes")).toBeVisible();
  await expect.element(screen.getByText("Check mobile dark sidebar contrast")).toBeVisible();
  await expect.element(screen.getByText("Yesterday")).toBeVisible();
  await expect.element(screen.getByText("Merge upstream v0.42")).toBeVisible();
  await expect.element(screen.getByText("Hides tomorrow")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Yesterday archived task");

  // No manual mutation controls exist anywhere in the sidebar panel.
  expect(screen.container.querySelector("[data-bot-todos-add-trigger]")).toBeNull();
  expect(screen.container.querySelector("[data-bot-todos-add-form]")).toBeNull();

  // Unlinked item renders as pure read-only (not a button) and never navigates or mutates.
  const unlinkedRow = screen.container.querySelector('[data-bot-todo-row="todo-carried"]')!;
  expect(unlinkedRow.querySelector("button")).toBeNull();
  expect(unlinkedRow.querySelector('[data-bot-todo-readonly="true"]')).not.toBeNull();

  // Same-origin item with a linked worker thread jumps straight to the linked thread.
  await userEvent.click(
    screen.getByRole("button", { name: 'Open conversation for "Compare Q1 competitor pricing"' }),
  );
  expect(navigateSpy).toHaveBeenLastCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: envId, threadId: delegatedThreadId },
  });

  // Project-origin item jumps to its origin thread.
  await userEvent.click(
    screen.getByRole("button", { name: 'Open conversation for "Confirm 0.9 release notes"' }),
  );
  expect(navigateSpy).toHaveBeenLastCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: envId, threadId: projectThreadId },
  });

  // Historical bot conversation item jumps to the Bot workbench with threadId search param.
  await userEvent.click(
    screen.getByRole("button", { name: 'Open conversation for "Merge upstream v0.42"' }),
  );
  expect(navigateSpy).toHaveBeenLastCalledWith({
    to: "/bots/$environmentId/$botId",
    params: { environmentId: envId, botId },
    search: { threadId: historicalConversationId },
  });

  // Bot group origin jumps to the bot group route.
  await userEvent.click(
    screen.getByRole("button", { name: 'Open conversation for "Coordinate incident triage"' }),
  );
  expect(navigateSpy).toHaveBeenLastCalledWith({
    to: "/bot-groups/$environmentId/$groupId",
    params: { environmentId: envId, groupId },
  });

  // History dialog is read-only (no Reopen buttons) and clicking an archived row navigates + closes dialog.
  await userEvent.click(screen.getByRole("button", { name: "Completed history" }));
  await expect.element(page.getByText("Yesterday archived task")).toBeVisible();
  expect(page.getByRole("button", { name: "Reopen" }).query()).toBeNull();

  await userEvent.click(
    page.getByRole("button", { name: 'Open conversation for "Yesterday archived task"' }),
  );
  expect(navigateSpy).toHaveBeenLastCalledWith({
    to: "/$environmentId/$threadId",
    params: { environmentId: envId, threadId: archivedThreadId },
  });

  // Zero mutation RPCs were ever invoked.
  expect(toggleSpy).not.toHaveBeenCalled();
  expect(upsertSpy).not.toHaveBeenCalled();
});

it("falls back to linked background run thread or bot main conversation when originThreadId is null", async () => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const mainThreadId = botConversationThreadId(botId, 3);
  const runId = BotRunId.make("run-42");
  const runThreadId = ThreadId.make("thread-bg-run-42");

  mockBotReadOnlyAtoms({
    todos: [
      makeTodo({
        id: "todo-run",
        title: "Nightly benchmark sweep",
        status: "in_progress",
        originThreadId: null,
        linkedRunId: runId,
      }),
      makeTodo({
        id: "todo-main",
        title: "Weekly digest summary",
        status: "pending",
        originThreadId: null,
      }),
    ],
    bots: [{ id: botId, conversationThreadId: mainThreadId } as unknown as Bot],
    runningRuns: [
      { id: runId, botId, threadState: "opened", threadId: runThreadId } as unknown as BotRun,
    ],
  });

  const registry = AtomRegistry.make();
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <BotOutcomeTodosSection environmentId={envId} botId={botId} />
    </RegistryContext.Provider>,
  );
  const navigateSpy = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

  await userEvent.click(
    screen.getByRole("button", { name: 'Open conversation for "Nightly benchmark sweep"' }),
  );
  expect(navigateSpy).toHaveBeenLastCalledWith({
    to: "/bots/$environmentId/$botId",
    params: { environmentId: envId, botId },
    search: { threadId: runThreadId },
  });

  await userEvent.click(
    screen.getByRole("button", { name: 'Open conversation for "Weekly digest summary"' }),
  );
  expect(navigateSpy).toHaveBeenLastCalledWith({
    to: "/bots/$environmentId/$botId",
    params: { environmentId: envId, botId },
    search: {},
  });
});

it("renders clean read-only empty state and respects prefers-reduced-motion", async () => {
  const originalMatchMedia = window.matchMedia;
  onTestFinished(() => {
    window.matchMedia = originalMatchMedia;
    vi.restoreAllMocks();
  });
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)",
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));

  mockBotReadOnlyAtoms({ todos: [] });
  const registry = AtomRegistry.make();
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <BotOutcomeTodosPanel environmentId={envId} threadId={botConversationThreadId(botId, 1)} />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("Outcomes")).toBeVisible();
  await expect.element(screen.getByText("No outcomes yet")).toBeVisible();
  expect(screen.container.querySelector("[data-bot-todos-add-trigger]")).toBeNull();
});
