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

it("keeps long synthetic board ids and branch badges from overlapping or overflowing cards", async () => {
  const inboxId = "inbox:52cf7630-28f4-4d0b-86db-d97bb40812ce";
  const sessionId = "work_session:mcp:launch:e6b9a5640872ffaa37dd5e5b4264";
  const snapshot = makeSnapshot([
    makeItem(inboxId, {
      title: "Bot commitment still open after three follow-ups",
      lane: "needs_action",
      projectId: null,
      projectName: null,
      branch: null,
      blockerKind: "decision",
      blockerSummary: "Review the outstanding commitment and decide who should follow up.",
    }),
    makeItem(sessionId, {
      title: "[MMF] charades generator · interactive tool & candidate domains",
      lane: "done",
      projectName: "venture-os",
      branch: "site/5921280e-57e4-4df3-89ee-b1b1c7ec048e",
      outcomeSummary: "Launched and verified",
    }),
  ]);

  const { ui } = setup(AsyncResult.success(snapshot));
  await using _screen = await render(ui);

  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByText("Orbit · Dispatch board")).toBeVisible();

  for (const id of [inboxId, sessionId]) {
    const card = document.querySelector<HTMLElement>(`[data-board-card="${id}"]`);
    expect(card).not.toBeNull();
    const cardRect = card!.getBoundingClientRect();
    const idEl = card!.querySelector<HTMLElement>("[data-board-card-id]");
    expect(idEl).not.toBeNull();
    expect(idEl!.dataset.boardCardId).toBe(id);
    const idRect = idEl!.getBoundingClientRect();
    const statusBadge = card!.querySelector<HTMLElement>("[data-slot='badge']");
    expect(statusBadge).not.toBeNull();
    const badgeRect = statusBadge!.getBoundingClientRect();

    expect(badgeRect.right).toBeLessThanOrEqual(idRect.left + 0.5);
    expect(idRect.right).toBeLessThanOrEqual(cardRect.right + 1);
    for (const badge of card!.querySelectorAll<HTMLElement>("[data-slot='badge']")) {
      expect(badge.getBoundingClientRect().right).toBeLessThanOrEqual(cardRect.right + 1);
    }
  }
});
