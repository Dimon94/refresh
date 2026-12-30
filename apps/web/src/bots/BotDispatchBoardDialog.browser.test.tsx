import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  BotBoardItemId,
  BotId,
  type Bot,
  type BotBoardItem,
  type BotBoardSnapshot,
} from "@t3tools/contracts/bots";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import appCss from "../index.css?inline";
import { render } from "../../test/render";
import { environmentThreadShells } from "../state/threads";
import { BotDispatchBoardDialog } from "./BotDispatchBoardDialog";
import { botBoardDialog, botEnvironment } from "./state";

const env = EnvironmentId.make("local");
const botId = BotId.make("bot-orbit");
const now = IsoDateTime.make("2026-12-29T10:00:00.000Z");

const orbitBot: Bot = {
  id: botId,
  name: "Orbit",
  avatar: {
    shape: "circle",
    color: "blue",
    eyes: "dot",
  },
  homeProjectId: ProjectId.make("proj-refresh"),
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

function makeItem(id: string, overrides: Partial<BotBoardItem> = {}): BotBoardItem {
  return {
    id: BotBoardItemId.make(id),
    botId,
    parentItemId: null,
    title: `Task ${id}`,
    lane: "backlog",
    kind: "dispatch",
    priority: 2,
    projectId: ProjectId.make("proj-refresh"),
    projectName: "refresh",
    branch: "feat/kanban",
    linkedThreadId: null,
    linkedRunId: null,
    linkedDelegatedTaskId: null,
    linkedCommitmentId: null,
    linkedInboxId: null,
    linkedTodoId: null,
    executorLabel: "Orbit",
    activityPhase: null,
    activityLabel: null,
    blockerKind: null,
    blockerSummary: null,
    steps: [],
    progressDone: NonNegativeInt.make(0),
    progressTotal: NonNegativeInt.make(0),
    outcomeSummary: null,
    artifacts: [],
    source: "explicit",
    readOnly: false,
    stalled: false,
    elapsedSec: NonNegativeInt.make(120),
    idleSec: NonNegativeInt.make(0),
    createdBy: "bot",
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    archivedAt: null,
    ...overrides,
  };
}

function makeSnapshot(items: ReadonlyArray<BotBoardItem>): BotBoardSnapshot {
  const needsAction = items.filter((item) => item.lane === "needs_action").length;
  const inProgress = items.filter((item) => item.lane === "in_progress").length;
  const backlog = items.filter((item) => item.lane === "backlog").length;
  const doneToday = items.filter((item) => item.lane === "done").length;
  return {
    botId,
    capturedAt: now,
    items,
    counts: {
      needsAction: NonNegativeInt.make(needsAction),
      inProgress: NonNegativeInt.make(inProgress),
      backlog: NonNegativeInt.make(backlog),
      doneToday: NonNegativeInt.make(doneToday),
      stalled: NonNegativeInt.make(0),
      archived: NonNegativeInt.make(0),
    },
    awarenessSummary:
      "[Dispatch Board · needs_action=1 in_progress=1 backlog=0 done_today=1]\nNeeds Action:\n- #brd-1 Approve release build",
    awarenessMode: "snapshot",
    awarenessChars: NonNegativeInt.make(110),
    awarenessBudgetChars: NonNegativeInt.make(2400),
  };
}

function setup(boardResult: AsyncResult.AsyncResult<BotBoardSnapshot, unknown>) {
  vi.restoreAllMocks();

  vi.spyOn(botEnvironment, "list").mockReturnValue(Atom.make(AsyncResult.success([orbitBot])));
  vi.spyOn(botEnvironment, "runningRuns").mockReturnValue(Atom.make(AsyncResult.success([])));
  vi.spyOn(botEnvironment.board, "subscribe").mockReturnValue(Atom.make(boardResult as never));
  vi.spyOn(botEnvironment.board.create, "permissionAtom").mockReturnValue(Atom.make(true));
  vi.spyOn(botEnvironment.board.approve, "permissionAtom").mockReturnValue(Atom.make(true));

  const registry = AtomRegistry.make({
    initialValues: [
      [botBoardDialog, { environmentId: env, botId }],
      [environmentThreadShells.quietThreadShellsAtom, []],
    ],
  });
  onTestFinished(() => registry.dispose());

  return {
    registry,
    ui: (
      <RegistryContext value={registry}>
        <style>{appCss}</style>
        <BotDispatchBoardDialog />
      </RegistryContext>
    ),
  };
}

it("renders lanes, switches to By project view, toggles Agent view snapshot, and filters tasks", async () => {
  const snapshot = makeSnapshot([
    makeItem("brd-1", {
      title: "Approve release build",
      lane: "needs_action",
      blockerKind: "approval",
      blockerSummary: "Needs human sign-off before DMG notarization",
    }),
    makeItem("brd-2", {
      title: "Verify WebSocket board sync",
      lane: "in_progress",
      activityPhase: "tool",
      activityLabel: "vp run check:changed",
      progressDone: NonNegativeInt.make(2),
      progressTotal: NonNegativeInt.make(3),
      linkedThreadId: ThreadId.make("thread-sync-1"),
    }),
    makeItem("brd-3", {
      title: "Shipped BotDatabase migration",
      lane: "done",
      outcomeSummary: "bot_board_items created cleanly",
    }),
  ]);

  const { ui } = setup(AsyncResult.success(snapshot));
  await using _screen = await render(ui);

  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText("Orbit · Dispatch board")).toBeVisible();
  await expect.element(dialog.getByText("Approve release build")).toBeVisible();
  await expect.element(dialog.getByText("Verify WebSocket board sync")).toBeVisible();
  await expect.element(dialog.getByText("Shipped BotDatabase migration")).toBeVisible();

  await userEvent.click(dialog.getByRole("button", { name: "Agent view" }));
  await expect.element(dialog.getByText(/\[Dispatch Board/)).toBeVisible();

  await userEvent.click(dialog.getByRole("tab", { name: "By project" }));
  await expect.element(dialog.getByText("1 needs action")).toBeVisible();
  await expect.element(dialog.getByText("1 active")).toBeVisible();

  const search = dialog.getByLabelText("Filter dispatch board");
  await userEvent.fill(search, "nonexistent-task-xyz");
  await expect.element(dialog.getByText("No matching tasks")).toBeVisible();
});

it("renders stage group badges only for cards whose steps declare parallelGroup or stageSkill", async () => {
  const snapshot = makeSnapshot([
    makeItem("brd-plain", {
      title: "Plain card without stages",
      lane: "in_progress",
      steps: [{ id: "s1", text: "Do work", status: "running" }],
      progressDone: NonNegativeInt.make(0),
      progressTotal: NonNegativeInt.make(1),
    }),
    makeItem("brd-staged", {
      title: "Multi-stage rollout",
      lane: "in_progress",
      steps: [
        {
          id: "st-1",
          text: "Server schema",
          status: "completed",
          parallelGroup: "wave-1",
          stageSkill: "bot-dispatch",
        },
        {
          id: "st-2",
          text: "Web settings",
          status: "running",
          parallelGroup: "wave-1",
          stageSkill: "bot-dispatch",
        },
        {
          id: "st-3",
          text: "Quality gate",
          status: "pending",
          parallelGroup: "gate",
          stageSkill: "bot-quality",
        },
      ],
      progressDone: NonNegativeInt.make(1),
      progressTotal: NonNegativeInt.make(3),
    }),
  ]);

  const { ui } = setup(AsyncResult.success(snapshot));
  await using _screen = await render(ui);

  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText("wave-1 · bot-dispatch")).toBeVisible();
  await expect.element(dialog.getByText("1/2")).toBeVisible();
  await expect.element(dialog.getByText("gate · bot-quality")).toBeVisible();
  expect(document.querySelectorAll("[data-board-stage-groups]")).toHaveLength(1);
});

it("renders first-use empty state when the board has no items", async () => {
  const { ui } = setup(AsyncResult.success(makeSnapshot([])));
  await using screen = await render(ui);

  await expect.element(screen.getByText("No tasks on the dispatch board yet")).toBeVisible();
  await expect.element(screen.getByText("Create first task")).toBeVisible();
});

it("renders recoverable sync error banner with retry action on failure", async () => {
  const { ui } = setup(AsyncResult.failure(Cause.fail(new Error("WebSocket disconnected"))));
  await using screen = await render(ui);

  await expect.element(screen.getByText("Sync interrupted")).toBeVisible();
  await expect.element(screen.getByText("Retry")).toBeVisible();
});

it("truncates long session/inbox IDs and long branch names without badge overlap or card overflow", async () => {
  const longSessionId = "session:mcp:launch:e6b9a5640872ffaa37dd5e5b4264";
  const longInboxId = "inbox:cf9deefb-702d-49ab-9eeb-4aa36dc78e86";
  const longBranch = "site/5921280e-57e4-4df3-89ee-b1b1c7ec048e";

  const snapshot = makeSnapshot([
    makeItem(longInboxId, {
      title: "Approve production deployment for venture-os",
      lane: "needs_action",
      blockerKind: "decision",
      projectName: "venture-os-platform-core",
      branch: longBranch,
    }),
    makeItem(longSessionId, {
      title: "[MMF] charades generator · interactive tool & candidate domains",
      lane: "done",
      projectName: "venture-os",
      branch: longBranch,
      linkedThreadId: ThreadId.make("mcp:launch:e6b9a5640872ffaa37dd5e5b4264"),
    }),
  ]);

  const { ui } = setup(AsyncResult.success(snapshot));
  await using _screen = await render(ui);

  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText("session:5b4264")).toBeVisible();
  await expect.element(dialog.getByText("inbox:c78e86")).toBeVisible();

  for (const id of [longInboxId, longSessionId]) {
    const card = document.querySelector(`[data-board-card="${id}"]`) as HTMLElement;
    const idEl = card.querySelector(`[data-board-card-id="${id}"]`) as HTMLElement;
    const branchEl = card.querySelector(`[data-board-card-branch="${id}"]`) as HTMLElement;
    const statusBadge = card.querySelector("span.shrink-0") as HTMLElement;
    const cardRect = card.getBoundingClientRect();
    const idRect = idEl.getBoundingClientRect();
    const branchRect = branchEl.getBoundingClientRect();
    const badgeRect = statusBadge.getBoundingClientRect();

    expect(badgeRect.right).toBeLessThanOrEqual(idRect.left + 1);
    expect(idRect.right).toBeLessThanOrEqual(cardRect.right + 1);
    expect(branchRect.right).toBeLessThanOrEqual(cardRect.right + 1);
    for (const badge of card.querySelectorAll<HTMLElement>("[data-slot='badge']")) {
      expect(badge.getBoundingClientRect().right).toBeLessThanOrEqual(cardRect.right + 1);
    }
  }
});
