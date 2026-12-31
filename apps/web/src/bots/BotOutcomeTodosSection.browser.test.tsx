import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, IsoDateTime } from "@t3tools/contracts/baseSchemas";
import {
  BotId,
  BotUserTodoId,
  botConversationThreadId,
  type BotUserTodo,
} from "@t3tools/contracts/bots";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { fakeTimers, render } from "../../test/render";
import { BotOutcomeTodosPanel } from "./BotOutcomeTodosSection";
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

it("renders active, carried-over, and today-completed outcomes, hides yesterday completions, and supports manual toggle + history reopen", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(FIXED_NOW_MS);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const initialTodos: BotUserTodo[] = [
    makeTodo({
      id: "todo-active",
      title: "Compare Q1 competitor pricing",
      status: "in_progress",
      resultSummary: "Auditing 4 annual plans",
    }),
    makeTodo({
      id: "todo-waiting",
      title: "Confirm 0.9 release notes",
      status: "waiting",
      resultSummary: "Decide whether to keep Beta label",
    }),
    makeTodo({
      id: "todo-carried",
      title: "Check mobile dark sidebar contrast",
      status: "pending",
      createdAt: FIXED_YESTERDAY_ISO,
    }),
    makeTodo({
      id: "todo-done-today",
      title: "Merge upstream v0.42",
      status: "completed",
      resultSummary: "14 commits landed, check:changed green",
      completedAt: FIXED_TODAY_ISO,
      completedBy: "bot",
    }),
    makeTodo({
      id: "todo-done-yesterday",
      title: "Yesterday archived task",
      status: "completed",
      resultSummary: "Completed yesterday",
      completedAt: FIXED_YESTERDAY_ISO,
      completedBy: "bot",
    }),
  ];

  const todosAtom = Atom.make(AsyncResult.success<readonly BotUserTodo[]>(initialTodos));
  const historyAtom = Atom.make(
    AsyncResult.success<readonly BotUserTodo[]>([initialTodos[3]!, initialTodos[4]!]),
  );

  vi.spyOn(botEnvironment.todos, "subscribe").mockReturnValue(todosAtom);
  vi.spyOn(botEnvironment.todos, "history").mockReturnValue(historyAtom);
  vi.spyOn(botEnvironment.todos.toggle, "permissionAtom").mockReturnValue(Atom.make(true));
  vi.spyOn(botEnvironment.todos.upsert, "permissionAtom").mockReturnValue(Atom.make(true));

  const registry = AtomRegistry.make();
  const toggleCalls: Array<{ id: BotUserTodoId; completed: boolean }> = [];
  vi.spyOn(botEnvironment.todos.toggle, "run").mockImplementation((_reg, value) =>
    Effect.sync(() => {
      toggleCalls.push({ id: value.input.id, completed: value.input.completed });
      const current = AsyncResult.getOrElse(registry.get(todosAtom), () => []);
      const updated = current.map((item) =>
        item.id === value.input.id
          ? {
              ...item,
              status: value.input.completed ? ("completed" as const) : ("pending" as const),
              completedAt: value.input.completed ? FIXED_TODAY_ISO : null,
              completedBy: value.input.completed ? ("user" as const) : null,
            }
          : item,
      );
      registry.set(todosAtom, AsyncResult.success(updated));
      return updated.find((item) => item.id === value.input.id)!;
    }),
  );

  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <BotOutcomeTodosPanel environmentId={envId} threadId={botConversationThreadId(botId, 1)} />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("Compare Q1 competitor pricing")).toBeVisible();
  await expect.element(screen.getByText("Confirm 0.9 release notes")).toBeVisible();
  await expect.element(screen.getByText("Check mobile dark sidebar contrast")).toBeVisible();
  await expect.element(screen.getByText("Yesterday")).toBeVisible();
  await expect.element(screen.getByText("Merge upstream v0.42")).toBeVisible();
  await expect.element(screen.getByText("Hides tomorrow")).toBeVisible();

  expect(screen.container.textContent).not.toContain("Yesterday archived task");

  await userEvent.click(
    screen.getByRole("button", { name: /Mark "Compare Q1 competitor pricing"/ }),
  );
  expect(toggleCalls).toEqual([{ id: BotUserTodoId.make("todo-active"), completed: true }]);

  await userEvent.click(screen.getByRole("button", { name: /Reopen "Merge upstream v0.42"/ }));
  expect(toggleCalls).toEqual([
    { id: BotUserTodoId.make("todo-active"), completed: true },
    { id: BotUserTodoId.make("todo-done-today"), completed: false },
  ]);

  await userEvent.click(screen.getByRole("button", { name: "Completed history" }));
  await expect.element(screen.getByText("Yesterday archived task")).toBeVisible();
});

it("respects prefers-reduced-motion without throwing during state transitions", async () => {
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

  const todosAtom = Atom.make(
    AsyncResult.success<readonly BotUserTodo[]>([
      makeTodo({
        id: "todo-rm",
        title: "Reduced motion task",
        status: "in_progress",
      }),
    ]),
  );
  vi.spyOn(botEnvironment.todos, "subscribe").mockReturnValue(todosAtom);
  vi.spyOn(botEnvironment.todos.toggle, "permissionAtom").mockReturnValue(Atom.make(true));
  vi.spyOn(botEnvironment.todos.upsert, "permissionAtom").mockReturnValue(Atom.make(true));

  const registry = AtomRegistry.make();
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <BotOutcomeTodosPanel environmentId={envId} threadId={botConversationThreadId(botId, 1)} />
    </RegistryContext.Provider>,
  );

  await expect.element(screen.getByText("Reduced motion task")).toBeVisible();
});

it("renders native empty state when 0 todos exist and supports manual + add via Enter and live check-off", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(FIXED_NOW_MS);
  onTestFinished(() => {
    vi.restoreAllMocks();
  });

  const todosAtom = Atom.make(AsyncResult.success<readonly BotUserTodo[]>([]));
  vi.spyOn(botEnvironment.todos, "subscribe").mockReturnValue(todosAtom);
  vi.spyOn(botEnvironment.todos.toggle, "permissionAtom").mockReturnValue(Atom.make(true));
  vi.spyOn(botEnvironment.todos.upsert, "permissionAtom").mockReturnValue(Atom.make(true));

  const registry = AtomRegistry.make();
  const upsertCalls: Array<{ title: string; status?: string | undefined }> = [];
  vi.spyOn(botEnvironment.todos.upsert, "run").mockImplementation((_reg, value) =>
    Effect.sync(() => {
      upsertCalls.push({ title: value.input.title, status: value.input.status });
      const created = makeTodo({
        id: "todo-manual-1",
        title: value.input.title,
        status: value.input.status ?? "pending",
      });
      const current = AsyncResult.getOrElse(registry.get(todosAtom), () => []);
      registry.set(todosAtom, AsyncResult.success([...current, created]));
      return created;
    }),
  );
  vi.spyOn(botEnvironment.todos.toggle, "run").mockImplementation((_reg, value) =>
    Effect.sync(() => {
      const current = AsyncResult.getOrElse(registry.get(todosAtom), () => []);
      const updated = current.map((item) =>
        item.id === value.input.id
          ? {
              ...item,
              status: value.input.completed ? ("completed" as const) : ("pending" as const),
              completedAt: value.input.completed ? FIXED_TODAY_ISO : null,
              completedBy: value.input.completed ? ("user" as const) : null,
            }
          : item,
      );
      registry.set(todosAtom, AsyncResult.success(updated));
      return updated.find((item) => item.id === value.input.id)!;
    }),
  );

  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <BotOutcomeTodosPanel environmentId={envId} threadId={botConversationThreadId(botId, 1)} />
    </RegistryContext.Provider>,
  );

  // Empty state stays visible instead of vanishing.
  await expect.element(screen.getByText("Outcomes")).toBeVisible();
  await expect.element(screen.getByText("No outcomes yet")).toBeVisible();

  // Open inline quick-add, cancel with Escape, reopen and submit via Enter.
  await userEvent.click(screen.getByRole("button", { name: "Add outcome" }));
  const input = screen.getByRole("textbox", { name: "Outcome title" });
  await expect.element(input).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByText("No outcomes yet")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Add outcome" }));
  await userEvent.fill(
    screen.getByRole("textbox", { name: "Outcome title" }),
    "Review PR #42 visual diff",
  );
  await userEvent.keyboard("{Enter}");

  expect(upsertCalls).toEqual([{ title: "Review PR #42 visual diff", status: "pending" }]);
  await expect.element(screen.getByText("Review PR #42 visual diff")).toBeVisible();

  // Check it off live.
  await userEvent.click(screen.getByRole("button", { name: /Mark "Review PR #42 visual diff"/ }));
  await expect.element(screen.getByText("Done today")).toBeVisible();
  await expect.element(screen.getByText("1/1")).toBeVisible();
});
