import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type {
  BotBoardItem,
  BotBoardLane,
  BotBoardSnapshot,
  BotBoardStep,
} from "@t3tools/contracts/bots";

export type BotBoardFilterLane = "all" | "needs_action" | "in_progress" | "backlog" | "done";

export type BotBoardViewMode = "kanban" | "repo";

export type BotBoardDialogUiState =
  | "loading"
  | "empty_first_use"
  | "empty_filtered"
  | "partial"
  | "ready"
  | "error_recoverable";

export interface BotBoardFilterInput {
  readonly lane: BotBoardFilterLane;
  readonly query: string;
  readonly includeArchived?: boolean;
}

export interface BotBoardLaneGroups {
  readonly needsAction: ReadonlyArray<BotBoardItem>;
  readonly backlog: ReadonlyArray<BotBoardItem>;
  readonly inProgress: ReadonlyArray<BotBoardItem>;
  readonly done: ReadonlyArray<BotBoardItem>;
  readonly archived: ReadonlyArray<BotBoardItem>;
}

export interface BotBoardProjectGroup {
  readonly key: string;
  readonly projectId: ProjectId | null;
  readonly projectName: string;
  readonly branch: string | null;
  readonly items: ReadonlyArray<BotBoardItem>;
  readonly needsActionCount: number;
  readonly inProgressCount: number;
  readonly backlogCount: number;
  readonly doneCount: number;
}

function laneSortOrder(lane: BotBoardLane): number {
  switch (lane) {
    case "needs_action":
      return 0;
    case "in_progress":
      return 1;
    case "backlog":
      return 2;
    case "done":
      return 3;
    case "archived":
      return 4;
  }
}

export interface BotBoardStageGroup {
  readonly key: string;
  readonly parallelGroup: string | null;
  readonly done: number;
  readonly running: number;
  readonly total: number;
  readonly skills: ReadonlyArray<string>;
}

export function summarizeBotBoardStepStages(
  steps: ReadonlyArray<BotBoardStep>,
): ReadonlyArray<BotBoardStageGroup> {
  if (!steps.some((step) => step.parallelGroup || step.stageSkill)) {
    return [];
  }
  const buckets = new Map<
    string,
    {
      readonly parallelGroup: string | null;
      done: number;
      running: number;
      total: number;
      readonly skills: Array<string>;
      readonly seenSkills: Set<string>;
    }
  >();
  for (const step of steps) {
    const group = step.parallelGroup?.trim() || null;
    const skill = step.stageSkill?.trim() || null;
    if (group === null && skill === null) continue;
    const key = group !== null ? `group:${group}` : `step:${step.id}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        parallelGroup: group,
        done: 0,
        running: 0,
        total: 0,
        skills: [],
        seenSkills: new Set(),
      };
      buckets.set(key, bucket);
    }
    bucket.total += 1;
    if (step.status === "completed") bucket.done += 1;
    else if (step.status === "running") bucket.running += 1;
    if (skill !== null && !bucket.seenSkills.has(skill)) {
      bucket.seenSkills.add(skill);
      bucket.skills.push(skill);
    }
  }
  return Array.from(buckets.entries()).map(([key, bucket]) => ({
    key,
    parallelGroup: bucket.parallelGroup,
    done: bucket.done,
    running: bucket.running,
    total: bucket.total,
    skills: bucket.skills,
  }));
}

export function sortBotBoardItems(items: ReadonlyArray<BotBoardItem>): ReadonlyArray<BotBoardItem> {
  return [...items].sort(
    (a, b) =>
      laneSortOrder(a.lane) - laneSortOrder(b.lane) ||
      Number(b.stalled) - Number(a.stalled) ||
      a.priority - b.priority ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      a.id.localeCompare(b.id),
  );
}

export function filterBotBoardItems(
  items: ReadonlyArray<BotBoardItem>,
  filter: BotBoardFilterInput,
  projectNameById?: ReadonlyMap<string, string>,
): ReadonlyArray<BotBoardItem> {
  const query = filter.query.trim().toLowerCase();
  const includeArchived = filter.includeArchived === true;
  return sortBotBoardItems(
    items.filter((item) => {
      if (!includeArchived && item.lane === "archived") return false;
      if (filter.lane !== "all" && item.lane !== filter.lane) return false;
      if (query.length === 0) return true;
      const resolvedProject =
        (item.projectId ? projectNameById?.get(item.projectId) : undefined) ??
        item.projectName ??
        "";
      const haystack = [
        item.id,
        item.title,
        resolvedProject,
        item.branch ?? "",
        item.blockerSummary ?? "",
        item.activityLabel ?? "",
        item.executorLabel ?? "",
        item.outcomeSummary ?? "",
        ...item.steps.flatMap((step) => [step.parallelGroup ?? "", step.stageSkill ?? ""]),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(query);
    }),
  );
}

export function groupBotBoardByLane(items: ReadonlyArray<BotBoardItem>): BotBoardLaneGroups {
  const needsAction: Array<BotBoardItem> = [];
  const backlog: Array<BotBoardItem> = [];
  const inProgress: Array<BotBoardItem> = [];
  const done: Array<BotBoardItem> = [];
  const archived: Array<BotBoardItem> = [];

  for (const item of sortBotBoardItems(items)) {
    switch (item.lane) {
      case "needs_action":
        needsAction.push(item);
        break;
      case "backlog":
        backlog.push(item);
        break;
      case "in_progress":
        inProgress.push(item);
        break;
      case "done":
        done.push(item);
        break;
      case "archived":
        archived.push(item);
        break;
    }
  }
  return { needsAction, backlog, inProgress, done, archived };
}

export function groupBotBoardByProject(
  items: ReadonlyArray<BotBoardItem>,
  projectNameById: ReadonlyMap<string, string> | undefined,
  unassignedLabel: string,
): ReadonlyArray<BotBoardProjectGroup> {
  const buckets = new Map<
    string,
    {
      readonly projectId: ProjectId | null;
      readonly projectName: string;
      branch: string | null;
      readonly items: Array<BotBoardItem>;
      needsActionCount: number;
      inProgressCount: number;
      backlogCount: number;
      doneCount: number;
    }
  >();

  for (const item of sortBotBoardItems(items)) {
    if (item.lane === "archived") continue;
    const key = item.projectId ?? "__general__";
    const resolvedName =
      (item.projectId ? projectNameById?.get(item.projectId) : undefined) ??
      item.projectName ??
      unassignedLabel;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        projectId: item.projectId,
        projectName: resolvedName,
        branch: item.branch,
        items: [],
        needsActionCount: 0,
        inProgressCount: 0,
        backlogCount: 0,
        doneCount: 0,
      };
      buckets.set(key, bucket);
    }
    if (bucket.branch === null && item.branch !== null) {
      bucket.branch = item.branch;
    }
    bucket.items.push(item);
    if (item.lane === "needs_action") bucket.needsActionCount += 1;
    else if (item.lane === "in_progress") bucket.inProgressCount += 1;
    else if (item.lane === "backlog") bucket.backlogCount += 1;
    else if (item.lane === "done") bucket.doneCount += 1;
  }

  return Array.from(buckets.entries())
    .map(([key, bucket]): BotBoardProjectGroup => ({ key, ...bucket }))
    .sort(
      (a, b) =>
        b.needsActionCount - a.needsActionCount ||
        b.inProgressCount - a.inProgressCount ||
        (a.projectId === null
          ? 1
          : b.projectId === null
            ? -1
            : a.projectName.localeCompare(b.projectName)),
    );
}

export function deriveBotBoardDialogState(input: {
  readonly isInitial: boolean;
  readonly isFailure: boolean;
  readonly hasCachedSnapshot: boolean;
  readonly totalVisibleItems: number;
  readonly filteredItemsCount: number;
  readonly hasActiveFilter: boolean;
}): BotBoardDialogUiState {
  if (input.isFailure) return "error_recoverable";
  if (input.isInitial && !input.hasCachedSnapshot) return "loading";
  if (input.totalVisibleItems === 0) return "empty_first_use";
  if (input.filteredItemsCount === 0 && input.hasActiveFilter) return "empty_filtered";
  if (input.totalVisibleItems <= 2) return "partial";
  return "ready";
}

export function summarizeBotBoardCounts(snapshot: BotBoardSnapshot | null | undefined) {
  if (!snapshot) {
    return {
      needsAction: 0,
      inProgress: 0,
      backlog: 0,
      doneToday: 0,
      stalled: 0,
      totalActive: 0,
    };
  }
  return {
    needsAction: snapshot.counts.needsAction,
    inProgress: snapshot.counts.inProgress,
    backlog: snapshot.counts.backlog,
    doneToday: snapshot.counts.doneToday,
    stalled: snapshot.counts.stalled,
    totalActive: snapshot.counts.needsAction + snapshot.counts.inProgress + snapshot.counts.backlog,
  };
}

const SHORT_ID_TAIL_LENGTH = 6;
const SHORT_ID_MAX_INLINE_LENGTH = 12;

export function formatBotBoardShortId(id: string): string {
  const trimmed = id.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.length <= SHORT_ID_MAX_INLINE_LENGTH) return `#${trimmed}`;
  const colonIndex = trimmed.indexOf(":");
  if (colonIndex > 0 && colonIndex < trimmed.length - 1) {
    const prefix = trimmed.slice(0, colonIndex);
    const tail = trimmed.slice(colonIndex + 1).slice(-SHORT_ID_TAIL_LENGTH);
    return `${prefix}:${tail}`;
  }
  return `#${trimmed.slice(0, 4)}…${trimmed.slice(-SHORT_ID_TAIL_LENGTH)}`;
}
