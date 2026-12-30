import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { BotBoardItemId, BotId, type BotBoardItem } from "@t3tools/contracts/bots";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveBotBoardDialogState,
  filterBotBoardItems,
  formatBotBoardShortId,
  groupBotBoardByLane,
  groupBotBoardByProject,
  sortBotBoardItems,
  summarizeBotBoardCounts,
  summarizeBotBoardStepStages,
} from "./botBoard.ts";

const now = IsoDateTime.make("2026-12-29T10:00:00.000Z");

function makeItem(id: string, overrides: Partial<BotBoardItem> = {}): BotBoardItem {
  return {
    id: BotBoardItemId.make(id),
    botId: BotId.make("bot-1"),
    parentItemId: null,
    title: `Task ${id}`,
    lane: "backlog",
    kind: "dispatch",
    priority: 2,
    projectId: null,
    projectName: null,
    branch: null,
    linkedThreadId: null,
    linkedRunId: null,
    linkedDelegatedTaskId: null,
    linkedCommitmentId: null,
    linkedInboxId: null,
    linkedTodoId: null,
    executorLabel: null,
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
    elapsedSec: NonNegativeInt.make(0),
    idleSec: NonNegativeInt.make(0),
    createdBy: "bot",
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    archivedAt: null,
    ...overrides,
  };
}

describe("botBoard pure helpers", () => {
  it("sorts items by lane urgency, priority, stalled flag, and recency", () => {
    const items = [
      makeItem("done-1", { lane: "done", priority: 1 }),
      makeItem("backlog-2", { lane: "backlog", priority: 2 }),
      makeItem("inprog-normal", { lane: "in_progress", priority: 2, stalled: false }),
      makeItem("inprog-stalled", { lane: "in_progress", priority: 2, stalled: true }),
      makeItem("need-p2", { lane: "needs_action", priority: 2 }),
      makeItem("need-p1", { lane: "needs_action", priority: 1 }),
    ];

    expect(sortBotBoardItems(items).map((item) => item.id)).toEqual([
      "need-p1",
      "need-p2",
      "inprog-stalled",
      "inprog-normal",
      "backlog-2",
      "done-1",
    ]);
  });

  it("filters by lane and free-text query across title, project name, branch, and id", () => {
    const projectMap = new Map<string, string>([["proj-1", "refresh"]]);
    const items = [
      makeItem("a1", {
        title: "Fix sidebar badge",
        lane: "needs_action",
        projectId: ProjectId.make("proj-1"),
        branch: "feat/kanban",
      }),
      makeItem("b2", {
        title: "Sync iOS build",
        lane: "in_progress",
        executorLabel: "Builder",
        linkedThreadId: ThreadId.make("t-1"),
      }),
      makeItem("c3", {
        title: "Archived old card",
        lane: "archived",
      }),
    ];

    expect(
      filterBotBoardItems(items, { lane: "all", query: "" }, projectMap).map((i) => i.id),
    ).toEqual(["a1", "b2"]);
    expect(
      filterBotBoardItems(items, { lane: "all", query: "refresh" }, projectMap).map((i) => i.id),
    ).toEqual(["a1"]);
    expect(
      filterBotBoardItems(items, { lane: "in_progress", query: "builder" }, projectMap).map(
        (i) => i.id,
      ),
    ).toEqual(["b2"]);
  });

  it("groups by lane and by project with per-project counters", () => {
    const projectMap = new Map<string, string>([["proj-a", "refresh"]]);
    const items = [
      makeItem("1", { lane: "needs_action", projectId: ProjectId.make("proj-a"), branch: "main" }),
      makeItem("2", { lane: "in_progress", projectId: ProjectId.make("proj-a") }),
      makeItem("3", { lane: "done" }),
      makeItem("4", { lane: "backlog" }),
    ];

    const lanes = groupBotBoardByLane(items);
    expect(lanes.needsAction).toHaveLength(1);
    expect(lanes.inProgress).toHaveLength(1);
    expect(lanes.backlog).toHaveLength(1);
    expect(lanes.done).toHaveLength(1);

    const groups = groupBotBoardByProject(items, projectMap, "General");
    expect(groups.map((g) => g.projectName)).toEqual(["refresh", "General"]);
    expect(groups[0]?.needsActionCount).toBe(1);
    expect(groups[0]?.inProgressCount).toBe(1);
    expect(groups[0]?.branch).toBe("main");
    expect(groups[1]?.doneCount).toBe(1);

    expect(
      summarizeBotBoardCounts({
        botId: BotId.make("bot-1"),
        capturedAt: now,
        items,
        counts: {
          needsAction: NonNegativeInt.make(1),
          inProgress: NonNegativeInt.make(1),
          backlog: NonNegativeInt.make(1),
          doneToday: NonNegativeInt.make(1),
          stalled: NonNegativeInt.make(0),
          archived: NonNegativeInt.make(0),
        },
        awarenessSummary: "",
        awarenessMode: "snapshot",
        awarenessChars: NonNegativeInt.make(0),
        awarenessBudgetChars: NonNegativeInt.make(2400),
      }),
    ).toEqual({
      needsAction: 1,
      inProgress: 1,
      backlog: 1,
      doneToday: 1,
      stalled: 0,
      totalActive: 3,
    });
  });

  it("derives all UI Stack states cleanly", () => {
    expect(
      deriveBotBoardDialogState({
        isInitial: true,
        isFailure: false,
        hasCachedSnapshot: false,
        totalVisibleItems: 0,
        filteredItemsCount: 0,
        hasActiveFilter: false,
      }),
    ).toBe("loading");

    expect(
      deriveBotBoardDialogState({
        isInitial: false,
        isFailure: true,
        hasCachedSnapshot: true,
        totalVisibleItems: 2,
        filteredItemsCount: 2,
        hasActiveFilter: false,
      }),
    ).toBe("error_recoverable");

    expect(
      deriveBotBoardDialogState({
        isInitial: false,
        isFailure: false,
        hasCachedSnapshot: true,
        totalVisibleItems: 0,
        filteredItemsCount: 0,
        hasActiveFilter: false,
      }),
    ).toBe("empty_first_use");

    expect(
      deriveBotBoardDialogState({
        isInitial: false,
        isFailure: false,
        hasCachedSnapshot: true,
        totalVisibleItems: 3,
        filteredItemsCount: 0,
        hasActiveFilter: true,
      }),
    ).toBe("empty_filtered");

    expect(
      deriveBotBoardDialogState({
        isInitial: false,
        isFailure: false,
        hasCachedSnapshot: true,
        totalVisibleItems: 1,
        filteredItemsCount: 1,
        hasActiveFilter: false,
      }),
    ).toBe("partial");

    expect(
      deriveBotBoardDialogState({
        isInitial: false,
        isFailure: false,
        hasCachedSnapshot: true,
        totalVisibleItems: 3,
        filteredItemsCount: 3,
        hasActiveFilter: false,
      }),
    ).toBe("ready");
  });

  it("keeps step progress invariants intact when passed PositiveInt/NonNegativeInt", () => {
    const item = makeItem("step-item", {
      lane: "in_progress",
      progressDone: NonNegativeInt.make(2),
      progressTotal: PositiveInt.make(4),
    });
    expect(item.progressDone).toBe(2);
    expect(item.progressTotal).toBe(4);
  });

  it("formats long prefixed and opaque board item IDs into compact non-overflowing labels", () => {
    expect(formatBotBoardShortId("brd-1")).toBe("#brd-1");
    expect(formatBotBoardShortId("session:mcp:launch:e6b9a5640872ffaa37dd5e5b4264")).toBe(
      "session:5b4264",
    );
    expect(formatBotBoardShortId("inbox:cf9deefb-702d-49ab-9eeb-4aa36dc78e86")).toBe(
      "inbox:c78e86",
    );
    expect(formatBotBoardShortId("run:b1a2c3d4-e5f6-7890-abcd-ef1234567890")).toBe("run:567890");
    expect(formatBotBoardShortId("abcdef1234567890fedcba")).toBe("#abcd…fedcba");
    expect(formatBotBoardShortId("   ")).toBe("");
  });

  it("summarizes parallelGroup and stageSkill step groups and matches them in board search", () => {
    expect(
      summarizeBotBoardStepStages([
        { id: "s1", text: "Plain step", status: "completed" },
        { id: "s2", text: "Another plain step", status: "pending" },
      ]),
    ).toEqual([]);

    const stagedSteps = [
      {
        id: "s1",
        text: "Contracts",
        status: "completed" as const,
        parallelGroup: "wave-1",
        stageSkill: "bot-dispatch",
      },
      {
        id: "s2",
        text: "Web UI",
        status: "running" as const,
        parallelGroup: "wave-1",
        stageSkill: "bot-dispatch",
      },
      {
        id: "s3",
        text: "Quality gate",
        status: "pending" as const,
        stageSkill: "bot-quality",
      },
    ];
    expect(summarizeBotBoardStepStages(stagedSteps)).toEqual([
      {
        key: "group:wave-1",
        parallelGroup: "wave-1",
        done: 1,
        running: 1,
        total: 2,
        skills: ["bot-dispatch"],
      },
      {
        key: "step:s3",
        parallelGroup: null,
        done: 0,
        running: 0,
        total: 1,
        skills: ["bot-quality"],
      },
    ]);

    const items = [
      makeItem("staged-1", { lane: "in_progress", steps: stagedSteps }),
      makeItem("plain-2", { lane: "in_progress", steps: [] }),
    ];
    expect(filterBotBoardItems(items, { lane: "all", query: "wave-1" }).map((i) => i.id)).toEqual([
      "staged-1",
    ]);
    expect(
      filterBotBoardItems(items, { lane: "all", query: "bot-quality" }).map((i) => i.id),
    ).toEqual(["staged-1"]);
  });
});
