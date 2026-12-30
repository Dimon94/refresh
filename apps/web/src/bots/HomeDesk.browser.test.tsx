import appCss from "../index.css?inline";
import { RegistryContext } from "@effect/atom-react";
import { HOME_WIDGETS_CONTRACT_VERSION } from "@t3tools/contracts/plugins";
import {
  BotGroupId,
  BotId,
  BotRunId,
  ScheduleId,
  botConversationThreadId,
  botHomeProjectId,
  type Bot,
  type BotGroup,
  type InboxItem,
  type BotRun,
} from "@t3tools/contracts/bots";
import {
  IsoDateTime,
  EnvironmentId,
  NonNegativeInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  projectBotPresence,
  type BotPresenceThreadShell,
} from "@t3tools/client-runtime/state/bots";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  makeThreadRequestsResolvedAnnouncer,
  type PendingThreadRequests,
  type ThreadPendingUserInput,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Cause from "effect/Cause";
import { useRef, type ComponentProps } from "react";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { act, render } from "../../test/render";
import { makeThreadFixture } from "../test-fixtures";
import { useComposerDraftStore } from "../composerDraftStore";
import {
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
} from "../questionAttachments";
import { toastManager } from "../components/ui/toast";
import { SidebarMenu, SidebarProvider } from "../components/ui/sidebar";
import { BotBackgroundRunsPanel } from "./BotBackgroundRunsPanel";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { BotHome } from "./BotHome";
import { BotManagementDialog } from "./BotManagementDialog";
import { BotRunList } from "./BotRunList";
import { BotSchedules } from "./BotSchedules";
import { SidebarBotInbox, SidebarBotsDock, SidebarPinnedBots } from "./BotSidebarSections";
import { BotWorkbench } from "./BotWorkbench";
import { SidebarUtilityPlugins } from "../plugins/SidebarUtilityPlugins";

import {
  environmentThreadShells,
  environmentThreadDetails,
  threadEnvironment,
} from "../state/threads";
import {
  botBoardDialog,
  botDialog,
  botEnvironment,
  deskLedgerAtom,
  inboxEnvironment,
} from "./state";
import { InboxCardTimelineRow, InboxConversationCard } from "./InboxConversationCard";
import { TimelineRowCtx } from "../components/chat/timelineRowContext";
import { HomeDesk } from "./InboxPage";
import { readThreadShell } from "../state/entities";
import {
  reloadPlugins,
  resetPluginHostForTests,
  setPluginHostOverridesForTests,
} from "../plugins/pluginHostStore";
import type { PluginHomeWidgetDefinition, PluginHomeWidgetSnapshot } from "../plugins/types";
import { sortHomePulseCards } from "./HomePulseCardShell";
import { CommandPalette } from "../components/CommandPaletteHost";
import { openCommandPalette } from "../commandPaletteBus";
import { Route as Index } from "../routes/_chat.index";
import { Route as Inbox } from "../routes/_chat.inbox";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  Outlet,
} from "@tanstack/react-router";

const defaultTestProjects = [
  {
    id: "project-test",
    environmentId: "local",
    title: "Workspace",
    archivedAt: null,
    workspaceRoot: "/workspace",
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-12-01T12:00:00.000Z",
    updatedAt: "2026-12-01T12:00:00.000Z",
    scripts: [],
  },
];
const channel = vi.hoisted(() => ({
  send: vi.fn(),
  allowed: true,
  projects: null as ReadonlyArray<Record<string, unknown>> | null,
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: { label: string }) => (value: unknown) =>
    channel.send(command.label, value),
}));
vi.mock("../state/primaryEnvironment", async (original) => ({
  ...(await original<typeof import("../state/primaryEnvironment")>()),
  primaryEnvironmentIdAtom: (await import("effect/reactivity")).Atom.make("local"),
}));
vi.mock("../state/threads", async (original) => {
  const actual = await original<typeof import("../state/threads")>();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      quietThreadShellsAtom: (await import("effect/reactivity")).Atom.make<
        ReadonlyArray<EnvironmentThreadShell>
      >([]),
      threadShellsAtom: (await import("effect/reactivity")).Atom.make<
        ReadonlyArray<EnvironmentThreadShell>
      >([]),
    },
  };
});
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readThreadShell: vi.fn(),
  useProjects: () => channel.projects ?? defaultTestProjects,
}));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  useEnvironmentScope: () => channel.allowed,
  readEnvironmentScope: () => channel.allowed,
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({ environments: [], isReady: true }),
}));

const env = EnvironmentId.make("local");
const now = "2026-12-01T12:00:00.000Z";
const shell = (id: string, overrides: Partial<EnvironmentThreadShell> = {}) =>
  makeThreadFixture({
    environmentId: env,
    id: ThreadId.make(id),
    title: id,
    ...overrides,
  });
const question: ThreadPendingUserInput = {
  requestId: RuntimeRequestId.make("ask"),
  createdAt: now,
  responseCapability: "message",
  dismissible: true,
  questions: [
    {
      id: "one",
      header: "Route",
      question: "Where?",
      multiSelect: false,
      options: [{ label: "East", description: "East" }],
    },
    {
      id: "two",
      header: "Steps",
      question: "Which steps?",
      multiSelect: true,
      options: [
        { label: "Build", description: "" },
        { label: "Test", description: "" },
      ],
    },
  ],
};
const approval = {
  requestId: RuntimeRequestId.make("permit"),
  requestKind: "command",
  responseCapability: "live",
  createdAt: now,
  detail: "Build sources",
} as const;
const proposal: InboxItem = {
  message: {
    id: "proposal",
    seq: 1,
    topic: "refresh.inbox",
    source: { kind: "user" },
    dedupeKey: "p",
    createdAt: now,
    payload: {
      title: "Ship update",
      detail: "Send the release",
      basis: "All checks pass",
      proposedAction: "Publish",
    },
  },
  decision: null,
};

function setup(
  options: {
    threads?: EnvironmentThreadShell[];
    quietShells?: EnvironmentThreadShell[];
    requests?: PendingThreadRequests;
    items?: InboxItem[];
    pendingResult?: AsyncResult.AsyncResult<readonly InboxItem[], Error>;
    projects?: ReadonlyArray<Record<string, unknown>>;
    runs?: BotRun[];
    sourceThread?: EnvironmentThreadShell;
  } = {},
) {
  vi.restoreAllMocks();
  channel.allowed = true;
  channel.projects = options.projects ?? null;
  channel.send.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  usePendingUserInputAnswers.setState({}, true);
  usePendingUserInputQuestionIndex.setState({}, true);
  const requests = Atom.make<PendingThreadRequests | null>(
    options.requests ?? { approvals: [], userInputs: [] },
  );
  const details = vi
    .spyOn(environmentThreadDetails, "pendingRequestsAtom")
    .mockReturnValue(requests);
  const pendingPage = Atom.make(
    options.pendingResult ?? AsyncResult.success<readonly InboxItem[]>(options.items ?? []),
  );
  const decidedPage = Atom.make(AsyncResult.success<readonly InboxItem[]>([]));
  vi.spyOn(inboxEnvironment, "list").mockImplementation(({ input }) =>
    input.state === "pending" ? pendingPage : decidedPage,
  );
  const source = Atom.make(
    AsyncResult.success(
      options.sourceThread
        ? { kind: "thread" as const, threadId: options.sourceThread.id }
        : { kind: "none" as const },
    ),
  );
  const sourceShellAtom = Atom.make(options.sourceThread ?? null);
  const nullShellAtom = Atom.make<EnvironmentThreadShell | null>(null);
  const quietThreadShellSpy = vi
    .spyOn(environmentThreadShells, "quietThreadShellAtom")
    .mockImplementation((ref) =>
      options.sourceThread &&
      ref.environmentId === options.sourceThread.environmentId &&
      ref.threadId === options.sourceThread.id
        ? sourceShellAtom
        : nullShellAtom,
    );
  const sourceSpy = vi.spyOn(inboxEnvironment, "source").mockReturnValue(source);
  const count = Atom.make(AsyncResult.success(options.items?.length ?? 0));
  vi.spyOn(inboxEnvironment, "pendingCount").mockReturnValue(count);
  vi.spyOn(inboxEnvironment.decide, "permissionAtom").mockReturnValue(Atom.make(true));
  vi.spyOn(botEnvironment, "list").mockReturnValue(Atom.make(AsyncResult.success([])));
  const runningRuns = Atom.make<AsyncResult.AsyncResult<ReadonlyArray<BotRun>>>(
    AsyncResult.success(options.runs ?? []),
  );
  vi.spyOn(botEnvironment, "runningRuns").mockReturnValue(runningRuns);
  vi.mocked(readThreadShell).mockImplementation(
    (ref) =>
      options.threads?.find(
        (thread) => thread.id === ref.threadId && thread.environmentId === ref.environmentId,
      ) ?? null,
  );
  const registry = AtomRegistry.make({
    initialValues: [
      [environmentThreadShells.threadShellsAtom, options.threads ?? []],
      [environmentThreadShells.quietThreadShellsAtom, options.quietShells ?? []],
    ],
  });
  onTestFinished(() => registry.dispose());
  return {
    registry,
    runningRuns,
    count,
    requests,
    details,
    pendingPage,
    decidedPage,
    sourceSpy,
    quietThreadShellSpy,
    ui: (
      <RegistryContext value={registry}>
        <SidebarProvider>
          <SidebarBotInbox />
          <HomeDesk />
        </SidebarProvider>
      </RegistryContext>
    ),
  };
}
const failed = (message: string) => AsyncResult.failure(Cause.fail(new Error(message)));

it("opens Home from the root, legacy Inbox, sidebar and palette without taking over direct thread or draft visits", async () => {
  const { registry } = setup();
  // The file route reads auth from its parent; the fixture supplies an onboarded local workspace.
  vi.spyOn(Index, "useRouteContext").mockReturnValue({
    authGateState: { status: "authenticated" },
  } as ReturnType<typeof Index.useRouteContext>);
  const root = createRootRoute({
    component: () => (
      <SidebarProvider>
        <SidebarBotInbox />
        <CommandPalette>
          <Outlet />
        </CommandPalette>
      </SidebarProvider>
    ),
  });
  const component = Index.options.component!;
  const home = createRoute({ getParentRoute: () => root, path: "/", component });
  const legacy = createRoute({
    getParentRoute: () => root,
    path: "/inbox",
    beforeLoad: Inbox.options.beforeLoad as () => never,
  });
  const thread = createRoute({
    getParentRoute: () => root,
    path: "/$environmentId/$threadId",
    component: () => <p>Active thread</p>,
  });
  const draft = createRoute({
    getParentRoute: () => root,
    path: "/draft/$draftId",
    component: () => <p>Saved draft</p>,
  });
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: ["/local/original"] }),
    routeTree: root.addChildren([home, legacy, thread, draft]),
  });
  // This test drives the actual route components through its own memory router.
  await using screen = await render(
    <RegistryContext value={registry}>
      <RouterProvider router={router} />
    </RegistryContext>,
    { router: false },
  );
  await expect.element(screen.getByText("Active thread")).toBeVisible();
  await screen.getByRole("button", { name: "Home", exact: true }).click();
  await expect.element(screen.getByRole("main", { name: "Home" })).toBeVisible();
  await act(() => router.navigate({ to: "/inbox" }));
  expect(router.state.location.pathname).toBe("/");
  await act(() => router.navigate({ to: "/draft/$draftId", params: { draftId: "saved" } }));
  await expect.element(screen.getByText("Saved draft")).toBeVisible();
  openCommandPalette({ query: "inbox" });
  await page.getByRole("option", { name: /Open Home/ }).click();
  await expect.element(screen.getByRole("main", { name: "Home" })).toBeVisible();
  expect(router.state.location.pathname).toBe("/");
});

it("separates native approvals and decisions, gates responses and keeps the merged badge hidden after the last response", async () => {
  const { ui, requests, registry } = setup({
    threads: [shell("Compiler", { hasPendingApprovals: true })],
    requests: { approvals: [approval], userInputs: [] },
    items: [proposal],
  });
  channel.allowed = false;
  await using screen = await render(ui);
  const approve = screen.getByRole("button", { name: "Approve", exact: true });
  await expect.element(approve).toBeDisabled();
  expect(screen.container.querySelector('[data-home-zone="inbox"]')?.textContent).toContain(
    "Ship update",
  );
  expect(
    screen.container.querySelector('[data-home-zone="interrupt-resume"]')?.textContent,
  ).toContain("Build sources");
  await expect.element(screen.getByRole("button", { name: "Home 2" })).toBeVisible();
  channel.allowed = true;
  await screen.rerender(
    <RegistryContext value={registry}>
      <SidebarProvider>
        <SidebarBotInbox />
        <HomeDesk key="allowed" />
      </SidebarProvider>
    </RegistryContext>,
  );
  await approve.click();
  expect(channel.send).toHaveBeenCalledWith(threadEnvironment.respondToApproval.label, {
    environmentId: env,
    input: { threadId: "Compiler", requestId: "permit", decision: "accept" },
  });
  await expect.element(approve).not.toBeInTheDocument();
  await act(() => registry.set(requests, { approvals: [], userInputs: [] }));
  await screen.getByRole("button", { name: "Adopt", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Home", exact: true })).toBeVisible();
  expect(screen.container.querySelector("[data-sidebar-inbox]")?.textContent).toBe("Home");
});

it("shares multi-step answers with the thread, retries with intact drafts, and quietly converges on an already answered question", async () => {
  const thread = shell("Design", { hasPendingUserInput: true });
  const { ui, registry, requests } = setup({
    threads: [thread],
    requests: { approvals: [], userInputs: [question] },
  });
  await using screen = await render(ui);
  const key = userInputDraftKey(env, thread.id, question.requestId);
  const east = screen.getByRole("radio", { name: "East" });
  expect(east.element().closest("label")?.textContent).toBe("East");
  await east.click();
  await screen.getByRole("button", { name: "Next question" }).click();
  await screen.getByRole("checkbox", { name: "Build" }).click();
  await screen.getByRole("checkbox", { name: "Test" }).click();
  await screen.getByRole("link", { name: "Open conversation" }).click();
  expect(screen.router?.state.location.pathname).toBe("/local/Design");
  expect(usePendingUserInputQuestionIndex.getState()[key]).toBe(1);
  expect(usePendingUserInputAnswers.getState()[key]?.two?.selectedOptionValues).toEqual([
    "Build",
    "Test",
  ]);
  expect(channel.send).not.toHaveBeenCalled();
  await act(() => screen.router!.navigate({ to: "/" }));
  await screen.getByRole("button", { name: "Previous question" }).click();
  await expect.element(screen.getByRole("radio", { name: "East" })).toBeChecked();
  await screen.getByRole("button", { name: "Next question" }).click();
  const pending = Promise.withResolvers<ReturnType<typeof failed>>();
  channel.send.mockReturnValueOnce(pending.promise);
  const button = screen.getByRole("button", { name: "Submit answer" });
  const element = button.element() as HTMLButtonElement;
  await act(() => {
    element.click();
    element.click();
  });
  expect(channel.send).toHaveBeenCalledTimes(1);
  expect(channel.send).toHaveBeenCalledWith(threadEnvironment.respondToUserInput.label, {
    environmentId: env,
    input: {
      threadId: thread.id,
      requestId: "ask",
      answers: { one: "East", two: ["Build", "Test"] },
    },
  });
  await expect.element(button).not.toBeInTheDocument();
  await act(() => pending.resolve(failed("Offline")));
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Offline");
  await expect.element(screen.getByRole("checkbox", { name: "Build" })).toBeChecked();
  channel.send.mockResolvedValueOnce(failed("This question has already been answered."));
  await button.click();
  await expect.element(button).not.toBeInTheDocument();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  await act(() => registry.set(requests, { approvals: [], userInputs: [] }));
  expect(registry.get(deskLedgerAtom).size).toBe(0);
});

it("returns a timed-out Home answer to its thread draft and dismisses skippable questions", async () => {
  const thread = shell("Timeout", { hasPendingUserInput: true });
  const { ui } = setup({ threads: [thread], requests: { approvals: [], userInputs: [question] } });
  await using screen = await render(ui);
  const announce = makeThreadRequestsResolvedAnnouncer(env, thread.id);
  announce([{ id: question.requestId, status: "pending" }]);
  await screen.getByRole("textbox", { name: "Custom answer" }).fill("Keep this thought");
  await act(() => announce([{ id: question.requestId, status: "expired" }]));
  expect(
    useComposerDraftStore.getState().getComposerDraft({ environmentId: env, threadId: thread.id })
      ?.prompt,
  ).toContain("Keep this thought");
  await screen.getByRole("button", { name: "Dismiss question" }).click();
  expect(channel.send).toHaveBeenCalledWith(threadEnvironment.dismissUserInput.label, {
    environmentId: env,
    input: { threadId: thread.id, requestId: question.requestId },
  });
});

it("archives only stopped requests, restoring the card on failure", async () => {
  const stopped = shell("Stopped", { hasPendingApprovals: true });
  const live = shell("Working", {
    hasPendingApprovals: true,
    runtime: {
      status: "running",
      activeRunId: null,
      providerInstanceId: stopped.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: now,
    },
  });
  const { ui } = setup({
    threads: [stopped, live],
    requests: { approvals: [{ ...approval, responseCapability: "not_resumable" }], userInputs: [] },
  });
  channel.send.mockResolvedValueOnce(failed("Archive failed"));
  await using screen = await render(ui);
  const archive = screen.getByRole("button", { name: "Archive conversation" });
  await expect.element(archive).toBeVisible();
  await archive.click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Archive failed");
  await archive.click();
  await expect.element(screen.getByRole("link", { name: "Stopped" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("link", { name: "Working" })).toBeVisible();
  await expect.element(screen.getByText("Running: 0")).toBeVisible();
  expect(channel.send).toHaveBeenLastCalledWith(threadEnvironment.archive.label, {
    environmentId: env,
    input: { threadId: stopped.id },
  });
});

it("archives an Inbox source independently of its decision", async () => {
  const thread = shell("Source");
  const { ui } = setup({ items: [proposal], threads: [thread], sourceThread: thread });
  await using screen = await render(ui);
  await screen.getByRole("button", { name: "Ship update" }).click();
  const archive = screen.getByRole("button", { name: "Archive source conversation" });
  await expect
    .element(screen.getByRole("link", { name: "Open source conversation" }))
    .toHaveAttribute("href", "/local/Source");
  channel.send.mockResolvedValueOnce(failed("Archive refused"));
  await archive.click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Archive refused");
  await archive.click();
  await expect.element(archive).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Adopt", exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Home 1" })).toBeVisible();
  expect(channel.send).toHaveBeenLastCalledWith(threadEnvironment.archive.label, {
    environmentId: env,
    input: { threadId: thread.id },
  });
});

it("counts a decision once when the count stream updates before its list", async () => {
  const other = {
    ...proposal,
    message: {
      ...proposal.message,
      id: "second",
      seq: 2,
      payload: { title: "Next release", detail: "", basis: "", proposedAction: "" },
    },
  };
  const { registry, ui, count, pendingPage } = setup({ items: [proposal, other] });
  await using screen = await render(ui);
  await screen.getByRole("button", { name: "Adopt", exact: true }).first().click();
  const badge = screen.getByRole("button", { name: "Home 1" });
  await expect.element(badge).toBeVisible();
  await act(() => registry.set(count, AsyncResult.success(1)));
  await expect.element(badge).toBeVisible();
  await act(() => registry.set(pendingPage, AsyncResult.success([other])));
  await expect.element(badge).toBeVisible();
  expect(registry.get(deskLedgerAtom).size).toBe(0);
});

it("leaves rejection presets unselected initially, supports free-text or preset rejection, retains input on rollback and displays recorded decisions", async () => {
  const { ui, registry, decidedPage } = setup({ items: [proposal] });
  await using screen = await render(ui);
  await screen.getByRole("button", { name: "Ship update" }).click();
  const reject = screen.getByRole("button", { name: "Reject", exact: true });
  await reject.click();
  for (const label of [
    "Not right now",
    "Insufficient basis",
    "Risk or cost too high",
    "Out of scope",
    "Other",
  ]) {
    await expect
      .element(screen.getByRole("button", { name: label, exact: true }))
      .toHaveAttribute("aria-pressed", "false");
  }
  await reject.click();
  expect(channel.send).not.toHaveBeenCalled();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Enter a reason to reject this item.");
  const note = screen.getByRole("textbox", { name: "Additional details" });
  await note.fill("  needs more evidence  ");
  channel.send.mockResolvedValueOnce(failed("Offline"));
  await reject.click();
  expect(channel.send).toHaveBeenLastCalledWith(inboxEnvironment.decide.label, {
    environmentId: env,
    input: {
      messageId: "proposal",
      decision: { kind: "rejected", reason: "needs more evidence" },
    },
  });
  expect("reasonCode" in channel.send.mock.lastCall![1].input.decision).toBe(false);
  await expect.element(note).toHaveValue("  needs more evidence  ");
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Offline");
  await note.fill("");
  await screen.getByRole("button", { name: "Other", exact: true }).click();
  await reject.click();
  expect(channel.send).toHaveBeenCalledTimes(1);
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Enter a reason to reject this item.");
  await note.fill("  wait until Monday  ");
  channel.send.mockResolvedValueOnce(failed("Offline"));
  await reject.click();
  await expect.element(note).toHaveValue("  wait until Monday  ");
  await expect
    .element(screen.getByRole("button", { name: "Other", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Offline");
  expect(channel.send).toHaveBeenLastCalledWith(inboxEnvironment.decide.label, {
    environmentId: env,
    input: {
      messageId: "proposal",
      decision: { kind: "rejected", reasonCode: "other", reason: "wait until Monday" },
    },
  });
  await screen.getByRole("button", { name: "Out of scope" }).click();
  await note.fill("");
  channel.send.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail({ _tag: "AlreadyDecidedError" })),
  );
  await reject.click();
  await expect.element(screen.getByText("Ship update")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  expect(channel.send).toHaveBeenLastCalledWith(inboxEnvironment.decide.label, {
    environmentId: env,
    input: {
      messageId: "proposal",
      decision: { kind: "rejected", reasonCode: "out_of_scope", reason: "" },
    },
  });
  await screen.getByRole("tab", { name: "History", exact: true }).click();
  await act(() =>
    registry.set(
      decidedPage,
      AsyncResult.success([
        {
          ...proposal,
          decision: { kind: "rejected", reasonCode: "other", reason: "Another reason", at: now },
        },
        {
          ...proposal,
          message: {
            ...proposal.message,
            id: "preset-rejected",
            seq: 2,
            payload: { title: "Deferred rollout", detail: "", basis: "", proposedAction: "" },
          },
          decision: {
            kind: "rejected",
            reasonCode: "wrong_timing",
            reason: "Not right now",
            at: now,
          },
        },
      ]),
    ),
  );
  await screen.getByRole("button", { name: /Ship update/ }).click();
  await screen.getByRole("button", { name: /Deferred rollout/ }).click();
  await expect.element(screen.getByText("Another reason")).toBeVisible();
  await expect.element(screen.getByText("Other", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Not right now", { exact: true })).toBeVisible();
  expect(screen.getByText("Not right now", { exact: true }).elements()).toHaveLength(1);
});

it("deduplicates Running rows without subscribing to idle, archived or deleted thread details", async () => {
  const botThread = shell("Underlying");
  const runtime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: botThread.providerInstanceId,
    providerName: null,
    lastError: null,
    updatedAt: now,
  };
  const run: BotRun = {
    id: BotRunId.make("r"),
    botId: BotId.make("Reporter"),
    threadId: botThread.id,
    trigger: { kind: "topic", topic: "vos.signal", messageId: "m1", seq: 1 },
    input: null,
    templateVersion: null,
    startedAt: now,
    startReceivedAt: null,
    finishReceivedAt: null,
    endedAt: null,
    outcome: { status: "running" },
    outputCount: 0,
  };
  const { ui, details, runningRuns, registry } = setup({
    runs: [run],
    threads: [
      { ...botThread, runtime },
      shell("Ordinary", {
        runtime,
        lineage: { ...botThread.lineage, sideChat: true, parentThreadId: botThread.id },
      }),
      shell("Idle", { runtime: null }),
      shell("Archived", { archivedAt: now, hasPendingApprovals: true }),
      shell("Deleted", { deletedAt: now, hasPendingUserInput: true }),
    ],
  });
  await using screen = await render(ui);
  await screen.getByRole("button", { name: "Status & plugins" }).click();
  const toggle = screen.getByRole("button", { name: /Running.*2/ });
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect.element(screen.getByRole("button", { name: /Reporter.*Topic/ })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Ordinary" })).toBeVisible();
  await expect
    .element(screen.getByRole("region", { name: "Pulse" }).getByText("Underlying"))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Ordinary" }).click();
  expect(screen.router?.state.location.pathname).toBe("/local/Underlying");
  await act(() => screen.router!.navigate({ to: "/" }));
  await screen.getByRole("button", { name: /Reporter/ }).click();
  expect(screen.router?.state.location.pathname).toBe("/bots/local/Reporter");
  expect(screen.router?.state.location.search).toMatchObject({ threadId: "Underlying" });
  using toast = vi.spyOn(toastManager, "add").mockReturnValue("deleted-run");
  await act(() =>
    registry.set(runningRuns, AsyncResult.success([{ ...run, threadState: "deleted" }])),
  );
  await screen.getByRole("button", { name: /Reporter/ }).click();
  expect(toast).toHaveBeenCalledWith({ type: "info", title: "Thread deleted" });
  await toggle.click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  const filters = screen.getByRole("group", { name: "Filter cards" });
  expect(filters.getByRole("button").all()).toHaveLength(2);
  await filters.getByRole("button", { name: "Running" }).click();
  await expect.element(screen.getByRole("button", { name: "Ordinary" })).toBeVisible();
  await filters.getByRole("button", { name: "All" }).click();
  await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  await act(() => registry.set(runningRuns, AsyncResult.failure(Cause.die("stream disconnected"))));
  const pulseRegion = screen.getByRole("region", { name: "Pulse" });
  await expect
    .element(pulseRegion.getByRole("alert"))
    .toHaveTextContent("Could not load Bot runs.");
  await expect
    .element(pulseRegion.getByRole("article", { name: "Running" }))
    .toHaveAttribute("data-tone", "attention");
  expect(details).not.toHaveBeenCalled();
  expect(
    sortHomePulseCards([
      { id: "n", title: "", summary: "", tone: "neutral" },
      { id: "a", title: "", summary: "", tone: "attention", order: 2 },
      { id: "c", title: "", summary: "", tone: "critical" },
      { id: "b", title: "", summary: "", tone: "attention" },
    ]).map((card) => card.id),
  ).toEqual(["c", "b", "a", "n"]);
});

it("S2/S3 keeps Pulse focus temporary and preserves loaded metrics and manual collapse until escalation", async () => {
  const { ui } = setup();
  const update = Promise.withResolvers<PluginHomeWidgetSnapshot>();
  const storm: PluginHomeWidgetSnapshot = {
    tone: "attention",
    summary: "Watch",
    order: -1,
    badgeCount: 2,
  };
  const load = vi
    .fn<PluginHomeWidgetDefinition["load"]>()
    .mockResolvedValueOnce(storm)
    .mockReturnValueOnce(update.promise)
    .mockResolvedValue({ ...storm, tone: "critical" });
  const river: PluginHomeWidgetSnapshot = {
    tone: "critical",
    summary: "Flood alert",
    data: "River report",
    metrics: [
      { label: "Stations", value: "17" },
      { label: "Warnings", value: "2" },
    ],
  };
  const riverUpdate = Promise.withResolvers<PluginHomeWidgetSnapshot>();
  const loadRiver = vi
    .fn<PluginHomeWidgetDefinition["load"]>()
    .mockResolvedValueOnce(river)
    .mockReturnValueOnce(riverUpdate.promise)
    .mockResolvedValue(river);
  const widgets: PluginHomeWidgetDefinition[] = [
    {
      id: "clear",
      title: "Forecast",
      load: () => ({ tone: "neutral", summary: "Clear" }),
      render: () => <span>Clear skies</span>,
    },
    { id: "storm", title: "Storm", load, render: () => <span>Storm report</span> },
    {
      id: "flood",
      title: "Flood",
      load: loadRiver,
      render: ({ snapshot }) => (
        <>
          <p>{String(snapshot.data)}</p>
          <details>
            <summary>Other stations</summary>
            <p>Upland</p>
          </details>
        </>
      ),
    },
  ];
  onTestFinished(resetPluginHostForTests);
  setPluginHostOverridesForTests({
    environmentId: env,
    importModule: async () => ({
      slots: { homeWidgets: { contractVersion: HOME_WIDGETS_CONTRACT_VERSION, widgets } },
    }),
  });
  await reloadPlugins({
    hostVersion: "1",
    plugins: [
      {
        pluginId: "fixture.weather",
        title: "Weather",
        slots: ["homeWidgets"],
        clientUrl: "/api/plugins/fixture.weather/client/client.mjs",
        status: "enabled",
      },
    ],
  });
  await using screen = await render(ui);
  await expect.element(screen.getByRole("tab", { name: /Needs attention.*2/ })).toBeVisible();
  await screen.getByRole("button", { name: "Status & plugins" }).click();
  const pulse = screen.getByRole("region", { name: "Pulse" });
  const filters = pulse.getByRole("group", { name: "Filter cards" });
  const order = () =>
    pulse
      .getByRole("article")
      .elements()
      .map((el) => el.getAttribute("aria-label"));
  const flood = pulse.getByRole("article", { name: "Flood" });
  const stormCard = pulse.getByRole("article", { name: "Storm" });
  await expect.element(flood.getByText("River report")).toBeVisible();
  expect(order()).toEqual(["Flood", "Storm", "Forecast", "Running"]);
  await flood.getByText("Other stations").click();
  await expect.element(flood.getByText("Upland")).toBeVisible();
  await stormCard.getByRole("button").click();
  await filters.getByRole("button", { name: "Forecast" }).click();
  await expect.element(pulse.getByText("Clear skies")).toBeVisible();
  expect(order()).toEqual(["Forecast"]);
  await filters.getByRole("button", { name: "Running" }).click();
  await expect.element(pulse.getByText("Nothing is running.")).toBeVisible();
  await filters.getByRole("button", { name: "All" }).click();
  await expect.element(pulse.getByText("Clear skies")).not.toBeInTheDocument();
  await expect.element(stormCard.getByRole("button")).toHaveAttribute("aria-expanded", "false");
  const refresh = pulse.getByRole("button", { name: "Refresh" });
  await refresh.click();
  await expect.element(refresh).toHaveAttribute("aria-busy", "true");
  await expect.element(flood.getByText("17")).toBeVisible();
  await expect.element(flood.getByText("River report")).toBeVisible();
  await act(() => {
    update.resolve({ ...storm, summary: "Wind watch" });
    riverUpdate.resolve({ ...river, data: "River report updated" });
  });
  await expect.element(flood.getByText("River report updated")).toBeVisible();
  await expect.element(stormCard.getByText("Wind watch")).toBeVisible();
  await expect.element(stormCard.getByRole("button")).toHaveAttribute("aria-expanded", "false");
  await refresh.click();
  await expect.element(stormCard.getByText("Storm report")).toBeVisible();
  expect(order()).toEqual(["Storm", "Flood", "Forecast", "Running"]);
});

it("SidebarBotsDock stays chromeless, zero-overflow at 236px across 5/12/20 Bots, and opens searchable roster", async () => {
  const registry = AtomRegistry.make();
  const envId = EnvironmentId.make("local");
  const makeFixtureBot = (idx: number): Bot => {
    const id = BotId.make(`stress-bot-${idx}`);
    return {
      id,
      name: `Bot ${idx}`,
      avatar: { shape: "blob", color: "green", eyes: "dot" },
      homeProjectId: ProjectId.make(`project:stress-bot-${idx}`),
      conversationThreadId: botConversationThreadId(id, 1),
      modelSelection: { provider: "codex", model: "gpt-5.4" } as never,
      credentialRefs: [],
      allowedTopics: [],
      schedules: [],
      source: { kind: "manual" },
      status: "enabled",
      createdBy: { kind: "user" },
    };
  };
  const makeShell = (
    bot: Bot,
    overrides: Partial<BotPresenceThreadShell> = {},
  ): BotPresenceThreadShell => ({
    id: bot.conversationThreadId ?? botConversationThreadId(bot.id, 1),
    projectId: bot.homeProjectId,
    title: `${bot.name} work`,
    deletedAt: null,
    archivedAt: null,
    settledOverride: null,
    itemCount: 2,
    visibleItemCount: 2,
    latestUserMessageAt: "2026-12-16T00:00:00.000Z",
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    blockedOnThreadWait: false,
    connectionPhase: undefined,
    remoteWorking: false,
    activityPhase: null,
    activityLabel: null,
    updatedAt: "2026-12-16T00:00:00.000Z",
    lastVisitedAt: "2026-12-16T00:00:00.000Z",
    ...overrides,
  });

  const makeRouterWithDock = (count: number, runCount: number, todoCount: number) => {
    const bots = Array.from({ length: count }, (_, idx) => makeFixtureBot(idx));
    const shells: Array<BotPresenceThreadShell> = bots.map((bot, idx) => {
      if (idx < runCount) {
        return makeShell(bot, {
          runtime: {
            status: "running",
            activeRunId: RunId.make(`run-${idx}`),
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: "2026-12-16T00:00:00.000Z",
          },
          activityPhase: idx % 2 === 0 ? "tool" : "thinking",
          activityLabel: idx % 2 === 0 ? "vp test run" : "Planning",
        });
      }
      if (idx < runCount + todoCount) {
        const kind = (idx - runCount) % 3;
        if (kind === 0) return makeShell(bot, { hasPendingApprovals: true });
        if (kind === 1) {
          return makeShell(bot, {
            runtime: {
              status: "failed",
              activeRunId: null,
              providerInstanceId: ProviderInstanceId.make("codex"),
              providerName: "Codex",
              lastError: "timeout",
              updatedAt: "2026-12-16T02:00:00.000Z",
            },
            latestRun: {
              runId: RunId.make(`r-err-${idx}`),
              status: "failed",
              requestedAt: "2026-12-16T02:00:00.000Z",
              startedAt: "2026-12-16T02:00:00.000Z",
              completedAt: "2026-12-16T02:00:00.000Z",
              assistantMessageId: null,
            },
            lastVisitedAt: "2026-12-16T01:00:00.000Z",
          });
        }
        return makeShell(bot, {
          latestRun: {
            runId: RunId.make(`r-done-${idx}`),
            status: "completed",
            requestedAt: "2026-12-16T02:00:00.000Z",
            startedAt: "2026-12-16T02:00:00.000Z",
            completedAt: "2026-12-16T02:00:00.000Z",
            assistantMessageId: null,
          },
          lastVisitedAt: "2026-12-16T01:00:00.000Z",
        });
      }
      return makeShell(bot);
    });
    const rootRoute = createRootRoute({
      component: () => (
        <RegistryContext.Provider value={registry}>
          <style>{appCss}</style>
          <SidebarProvider>
            <ul style={{ width: "236px", margin: 0, padding: 0 }}>
              <SidebarBotsDock
                bots={bots}
                shells={shells}
                environmentId={envId}
                activeBotId={null}
                activeThreadId={null}
              />
            </ul>
            <Outlet />
          </SidebarProvider>
        </RegistryContext.Provider>
      ),
    });
    const indexRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      component: () => null,
    });
    const botRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/bots/$environmentId/$botId",
      component: () => null,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute, botRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    return <RouterProvider router={router} />;
  };

  for (const [count, runCount, todoCount] of [
    [5, 2, 1],
    [12, 4, 4],
    [20, 4, 0],
    [20, 6, 5],
  ] as const) {
    await using screen = await render(makeRouterWithDock(count, runCount, todoCount));
    const dock = document.querySelector<HTMLElement>("[data-sidebar-bots-dock]");
    const runningStage = document.querySelector<HTMLElement>("[data-bot-running-stage]");
    const idleStack = document.querySelector<HTMLElement>("[data-bot-idle-stack]");
    expect(dock).not.toBeNull();
    expect(runningStage).not.toBeNull();
    expect(idleStack).not.toBeNull();
    expect(dock!.scrollWidth).toBeLessThanOrEqual(dock!.clientWidth);
    expect(runningStage!.getBoundingClientRect().right).toBeLessThanOrEqual(
      idleStack!.getBoundingClientRect().left + 0.5,
    );
    expect(document.querySelector("[data-sidebar-bots] h3")).toBeNull();
    expect(document.querySelector("[data-bot-roster-trigger]")).not.toBeNull();

    if (count === 5) {
      await screen.container.querySelector<HTMLButtonElement>("[data-bot-roster-trigger]")!.click();
      await expect.element(page.getByPlaceholder("Search bots…")).toBeVisible();
    }

    if (count === 20 && todoCount === 0) {
      const plusRun = document.querySelector<HTMLButtonElement>("[data-bot-running-overflow]");
      expect(plusRun).not.toBeNull();
      const rect = plusRun!.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      expect(plusRun!.contains(hit)).toBe(true);
    }

    if (count === 20 && todoCount === 5) {
      expect(document.querySelectorAll("[data-bot-running-stage] [data-sidebar-bot]").length).toBe(
        3,
      );
      expect(document.querySelector("[data-bot-running-overflow]")?.textContent).toBe("+3");
      expect(document.querySelectorAll("[data-bot-idle-stack] [data-sidebar-bot]").length).toBe(3);
      expect(document.querySelector("[data-bot-idle-overflow]")?.textContent).toBe("+6");
      const triageRows = [...document.querySelectorAll("[data-bot-triage-row]")];
      expect(triageRows.length).toBe(3);
      expect(triageRows.map((el) => el.getAttribute("data-bot-triage-kind"))).toEqual([
        "waiting",
        "waiting",
        "error",
      ]);

      await page.getByRole("button", { name: /2 more actionable/i }).click();
      expect(document.querySelectorAll("[data-bot-triage-row]").length).toBe(5);

      await screen.container.querySelector<HTMLButtonElement>("[data-bot-idle-overflow]")!.click();
      const search = page.getByPlaceholder("Search bots…");
      await expect.element(search).toBeVisible();
      await search.fill("Bot 19");
      await expect.element(page.getByText("Bot 19")).toBeVisible();
    }
  }
});

it("SidebarBotsDock renders active multi-bot groups with 3-row fold and zero overflow at 236px", async () => {
  const envId = EnvironmentId.make("env-groups");
  const bots = Array.from({ length: 4 }, (_, idx) => {
    const id = BotId.make(`gbot-${idx}`);
    return {
      id,
      name: `Member ${idx}`,
      avatar: { shape: "blob", color: "blue", eyes: "dot" },
      homeProjectId: ProjectId.make(`bot-home:${id}`),
      conversationThreadId: null,
      modelSelection: { provider: "codex", model: "gpt-5.4" } as never,
      credentialRefs: [],
      allowedTopics: [],
      schedules: [],
      source: { kind: "manual" },
      status: "enabled",
      createdBy: { kind: "user" },
    } satisfies Bot;
  });

  const groups: Array<BotGroup> = Array.from({ length: 5 }, (_, idx) => ({
    id: BotGroupId.make(`group-${idx}`),
    name: `Release War Room With Long Name ${idx}`,
    epoch: 1,
    status: "active",
    memberBotIds: [bots[0]!.id, bots[1]!.id, bots[2]!.id],
    members: [
      {
        botId: bots[0]!.id,
        threadId: null,
        joinedAt: IsoDateTime.make("2026-12-16T01:00:00.000Z"),
      },
      {
        botId: bots[1]!.id,
        threadId: null,
        joinedAt: IsoDateTime.make("2026-12-16T01:00:00.000Z"),
      },
      {
        botId: bots[2]!.id,
        threadId: null,
        joinedAt: IsoDateTime.make("2026-12-16T01:00:00.000Z"),
      },
    ],
    activeTurn: null,
    pendingQueue: [],
    createdAt: IsoDateTime.make("2026-12-16T01:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-12-16T01:00:00.000Z"),
  }));

  const registry = AtomRegistry.make();
  const rootRoute = createRootRoute({
    component: () => (
      <RegistryContext.Provider value={registry}>
        <style>{appCss}</style>
        <SidebarProvider>
          <ul style={{ width: "236px", margin: 0, padding: 0 }}>
            <SidebarBotsDock
              bots={bots}
              groups={groups}
              shells={[]}
              environmentId={envId}
              activeBotId={null}
              activeGroupId={groups[0]!.id}
              activeThreadId={null}
            />
          </ul>
          <Outlet />
        </SidebarProvider>
      </RegistryContext.Provider>
    ),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => null,
  });
  const groupRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/bot-groups/$environmentId/$groupId",
    component: () => null,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, groupRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });

  await using screen = await render(<RouterProvider router={router} />);
  const dock = document.querySelector<HTMLElement>("[data-sidebar-bots-dock]");
  const groupsList = document.querySelector<HTMLElement>("[data-bot-groups-list]");
  expect(dock).not.toBeNull();
  expect(groupsList).not.toBeNull();
  expect(dock!.scrollWidth).toBeLessThanOrEqual(dock!.clientWidth);
  expect(groupsList!.scrollWidth).toBeLessThanOrEqual(groupsList!.clientWidth);
  expect(document.querySelectorAll("[data-bot-group-row]").length).toBe(3);

  await screen.container.querySelector<HTMLButtonElement>("[data-bot-groups-toggle]")!.click();
  expect(document.querySelectorAll("[data-bot-group-row]").length).toBe(5);
  expect(groupsList!.scrollWidth).toBeLessThanOrEqual(groupsList!.clientWidth);
});

it("DD-921 opens the exact skipped run with its reason and no conversation link", async () => {
  const botId = BotId.make("scheduled");
  const runs: BotRun[] = (["skipped_precheck", "skipped_gate"] as const).map((status, index) => ({
    id: BotRunId.make(status),
    botId,
    threadId: null,
    threadState: "not_started",
    trigger: { kind: "schedule", scheduleId: ScheduleId.make("daily"), dueAt: now },
    input: null,
    templateVersion: null,
    startedAt: now,
    endedAt: now,
    startReceivedAt: null,
    finishReceivedAt: null,
    outputCount: 0,
    outcome: { status, reason: index === 0 ? "No new tasks" : "Already assigned" },
  }));
  using _spy = vi
    .spyOn(botEnvironment, "runs")
    .mockReturnValue(Atom.make(AsyncResult.success(runs)));
  const detail = Atom.make(AsyncResult.success(runs[1]!));
  using _detail = vi.spyOn(botEnvironment, "run").mockReturnValue(detail);
  onTestFinished(() => appAtomRegistry.set(botDialog, null));
  await using screen = await render(
    <RegistryContext value={appAtomRegistry}>
      <BotRunList bot={{ id: botId }} environmentId={EnvironmentId.make("local")} />
    </RegistryContext>,
  );
  for (const run of runs) {
    const row = document.querySelector(`[data-bot-run="${run.id}"]`)!;
    expect(row.textContent).toContain("reason" in run.outcome ? run.outcome.reason : null);
    expect(row.querySelector("a")).toBeNull();
  }
  await screen.getByRole("button", { name: /Skipped by gate.*Already assigned/ }).click();
  await expect.element(screen.getByText("No thread was opened")).toBeVisible();
  expect(_detail).toHaveBeenCalledWith({ environmentId: "local", input: { runId: runs[1]!.id } });
  await expect.element(screen.getByText("Already assigned")).toBeVisible();
  await expect.element(screen.getByText("No new tasks")).not.toBeInTheDocument();
  expect(screen.container.querySelector("a")).toBeNull();
});

it("keeps Home out of cold start and surfaces an error Alert when pending inbox fails to load", async () => {
  const { ui } = setup({
    projects: [],
    pendingResult: AsyncResult.failure(Cause.fail(new Error("Inbox RPC failed"))),
  });
  await using screen = await render(ui);
  await expect.element(screen.getByText("What should we work on?")).not.toBeInTheDocument();
  const triageTab = screen.getByRole("tab", { name: "Needs attention" });
  await expect.element(triageTab).toHaveAttribute("aria-selected", "true");
  const alert = screen.getByRole("alert");
  await expect.element(alert).toHaveTextContent("Could not load Inbox items.");
  expect(alert.element().getAttribute("data-slot")).toBe("alert");
  expect(alert.element().getAttribute("data-variant")).toBe("error");
  await screen.getByRole("tab", { name: "Recent" }).click();
  await expect.element(screen.getByText("No recent conversations yet.")).toBeVisible();
  await triageTab.click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Could not load Inbox items.");
});

it("exposes accessible Home Tabs with aria-controls, roving tabIndex, and arrow-key switching", async () => {
  const recentBotId = BotId.make("bot-recent-filter");
  const recentBotHome = botHomeProjectId(recentBotId);
  const recentBot: Bot = {
    id: recentBotId,
    name: "Patrol",
    avatar: { shape: "blob", color: "blue", eyes: "dot" },
    homeProjectId: recentBotHome,
    conversationThreadId: botConversationThreadId(recentBotId, 1),
    modelSelection: { provider: "codex", model: "gpt-5.4" } as never,
    credentialRefs: [],
    allowedTopics: [],
    schedules: [],
    source: { kind: "manual" },
    status: "enabled",
    createdBy: { kind: "user" },
  };
  const { ui } = setup({
    items: [proposal],
    threads: [
      shell("Recent chat"),
      shell("bg-run-recent-hidden", {
        projectId: recentBotHome,
        title: "Scheduled background run",
        settledOverride: "settled",
      }),
    ],
  });
  using _botsSpy = vi
    .spyOn(botEnvironment, "list")
    .mockReturnValue(Atom.make(AsyncResult.success([recentBot])));
  await using screen = await render(ui);
  const tablist = screen.getByRole("tablist", { name: "Home" });
  await expect.element(tablist).toBeVisible();

  const triageTab = screen.getByRole("tab", { name: /Needs attention/ });
  const recentTab = screen.getByRole("tab", { name: "Recent" });
  await expect.element(triageTab).toHaveAttribute("aria-selected", "true");
  await expect.element(triageTab).toHaveAttribute("tabindex", "0");
  await expect.element(recentTab).toHaveAttribute("aria-selected", "false");
  await expect.element(recentTab).toHaveAttribute("tabindex", "-1");

  const triageControlsId = triageTab.element().getAttribute("aria-controls");
  expect(triageControlsId).toBeTruthy();
  const triagePanel = document.getElementById(triageControlsId!);
  expect(triagePanel?.getAttribute("role")).toBe("tabpanel");
  expect(triagePanel?.getAttribute("aria-labelledby")).toBe(triageTab.element().id);
  expect(triagePanel?.getAttribute("data-home-zone")).toBe("triage");

  (triageTab.element() as HTMLElement).focus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(recentTab).toHaveAttribute("aria-selected", "true");
  await expect.element(recentTab).toHaveAttribute("tabindex", "0");
  await expect.element(triageTab).toHaveAttribute("tabindex", "-1");
  await expect.element(screen.getByText("Recent chat")).toBeVisible();
  await expect.element(screen.getByText("Scheduled background run")).not.toBeInTheDocument();

  const recentControlsId = recentTab.element().getAttribute("aria-controls");
  expect(recentControlsId).toBeTruthy();
  const recentPanel = document.getElementById(recentControlsId!);
  expect(recentPanel?.getAttribute("role")).toBe("tabpanel");
  expect(recentPanel?.getAttribute("aria-labelledby")).toBe(recentTab.element().id);

  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(triageTab).toHaveAttribute("aria-selected", "true");
  await expect.element(screen.getByText("Ship update")).toBeVisible();

  const historyTab = screen.getByRole("tab", { name: "History", exact: true });
  await historyTab.click();
  await expect.element(historyTab).toHaveAttribute("aria-selected", "true");
  expect(screen.container.querySelector('[data-home-zone="inbox-history"]')).not.toBeNull();
  await triageTab.click();
  await expect.element(triageTab).toHaveAttribute("aria-selected", "true");
});

it("renders single-stop focusable disclosure rows, truncates long interrupt titles without crushing summary, and defines 16px touch prompt font size", async () => {
  const longTitle = "Very long thread title ".repeat(8).trim();
  const { registry } = setup({
    projects: [],
    threads: [shell(longTitle, { hasPendingApprovals: true })],
    requests: { approvals: [approval], userInputs: [] },
    items: [proposal],
  });
  const widgets: PluginHomeWidgetDefinition[] = [
    {
      id: "alert-widget",
      title: "Deploy Watch",
      load: () => ({ tone: "attention", summary: "1 warning" }),
      render: () => <span>Deploy details</span>,
    },
  ];
  onTestFinished(resetPluginHostForTests);
  setPluginHostOverridesForTests({
    environmentId: env,
    importModule: async () => ({
      slots: { homeWidgets: { contractVersion: HOME_WIDGETS_CONTRACT_VERSION, widgets } },
    }),
  });
  await reloadPlugins({
    hostVersion: "1",
    plugins: [
      {
        pluginId: "fixture.deploy",
        title: "Deploy",
        slots: ["homeWidgets"],
        clientUrl: "/api/plugins/fixture.deploy/client/client.mjs",
        status: "enabled",
      },
    ],
  });

  await using screen = await render(
    <div style={{ width: "480px" }}>
      <style>{appCss}</style>
      <RegistryContext value={registry}>
        <SidebarProvider>
          <HomeDesk />
        </SidebarProvider>
      </RegistryContext>
    </div>,
  );

  await expect.element(screen.getByText("Deploy Watch")).toBeVisible();
  const triageZone = screen.container.querySelector('[data-home-zone="triage"]')!;
  const articles = [...triageZone.querySelectorAll("article")];
  expect(articles.length).toBe(3);
  for (const article of articles) {
    const triggers = article.querySelectorAll('[data-slot="collapsible-trigger"]');
    expect(triggers).toHaveLength(1);
    expect(triggers[0]!.className).toContain("focus-visible:ring-inset");
    expect(triggers[0]!.className).toContain("focus-visible:ring-ring");
  }

  const summaryEl = screen.getByText("Build sources").element();
  const titleEl = screen.getByText(longTitle).element();
  expect(summaryEl.getBoundingClientRect().width).toBeGreaterThanOrEqual(80);
  expect(titleEl.getBoundingClientRect().width).toBeLessThanOrEqual(160);

  const probe = document.createElement("div");
  probe.style.fontSize = "var(--font-size-prompt-touch)";
  screen.container.appendChild(probe);
  expect(Number.parseFloat(getComputedStyle(probe).fontSize)).toBeGreaterThanOrEqual(16);
});

it("pins inline SidebarUtilityPlugins items via keyboard button and Shift+F10 without right-clicking", async () => {
  localStorage.removeItem("refresh.pluginSidebarPinOverrides");
  localStorage.removeItem("t3code.pluginSidebarPinOverrides");
  onTestFinished(() => {
    localStorage.removeItem("refresh.pluginSidebarPinOverrides");
    localStorage.removeItem("t3code.pluginSidebarPinOverrides");
    resetPluginHostForTests();
  });
  setPluginHostOverridesForTests({
    environmentId: env,
    importModule: async () => ({ slots: {} }),
  });
  await reloadPlugins({
    hostVersion: "1",
    plugins: [
      {
        pluginId: "fixture.notes",
        title: "Notes",
        slots: ["sidebar"],
        clientUrl: "/api/plugins/fixture.notes/client/client.mjs",
        status: "enabled",
      },
    ],
  });

  function Harness() {
    const utilityMenuRef = useRef<HTMLUListElement | null>(null);
    return (
      <SidebarProvider>
        <style>{appCss}</style>
        <div style={{ width: "240px" }}>
          <SidebarMenu ref={utilityMenuRef} className="flex-row items-center">
            <li className="size-8 shrink-0" />
            <SidebarUtilityPlugins containerRef={utilityMenuRef} />
          </SidebarMenu>
        </div>
      </SidebarProvider>
    );
  }

  await using screen = await render(<Harness />);
  const pinButton = screen.getByRole("button", { name: "Pin plugin Notes" });
  expect(pinButton.element().getAttribute("data-plugin-pin")).toBe("fixture.notes");
  (pinButton.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(pinButton).not.toBeInTheDocument();
  expect(JSON.parse(localStorage.getItem("refresh.pluginSidebarPinOverrides") ?? "{}")).toEqual({
    "fixture.notes": true,
  });

  localStorage.removeItem("refresh.pluginSidebarPinOverrides");
  localStorage.removeItem("t3code.pluginSidebarPinOverrides");
  await using secondScreen = await render(<Harness />);
  const pluginButton = secondScreen.getByRole("button", { name: "Open plugin Notes" });
  (pluginButton.element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  const menuPin = page.getByRole("menuitem", { name: "Pin to top" });
  await expect.element(menuPin).toBeVisible();
  await menuPin.click();
  await expect.element(pluginButton).not.toBeInTheDocument();
});

it("Home Desk tablist supports arrow/Home/End navigation, roving tabIndex, tabpanel wiring, and keeps in-flight triage mounted", async () => {
  const { ui } = setup({
    items: [proposal],
    threads: [shell("Recent work")],
  });
  await using screen = await render(ui);

  const tablist = screen.getByRole("tablist", { name: "Home" });
  await expect.element(tablist).toBeVisible();

  const triageTab = tablist.getByRole("tab", { name: /Needs attention.*1/ });
  const recentTab = tablist.getByRole("tab", { name: "Recent", exact: true });
  const historyTab = tablist.getByRole("tab", { name: "History", exact: true });

  const assertActiveTabAndPanel = async (
    active: ReturnType<typeof tablist.getByRole>,
    inactive: Array<ReturnType<typeof tablist.getByRole>>,
  ) => {
    await expect.element(active).toHaveAttribute("aria-selected", "true");
    await expect.element(active).toHaveAttribute("tabindex", "0");
    for (const tab of inactive) {
      await expect.element(tab).toHaveAttribute("aria-selected", "false");
      await expect.element(tab).toHaveAttribute("tabindex", "-1");
    }
    const activeEl = active.element();
    const panelId = activeEl.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    const panelEl = document.getElementById(panelId!);
    expect(panelEl).not.toBeNull();
    expect(panelEl!.getAttribute("role")).toBe("tabpanel");
    expect(panelEl!.getAttribute("aria-labelledby")).toBe(activeEl.id);
    expect(panelEl!.hidden).toBe(false);
  };

  await assertActiveTabAndPanel(triageTab, [recentTab, historyTab]);

  // Focus active tab and navigate with ArrowRight, End, Home, ArrowLeft
  (triageTab.element() as HTMLElement).focus();
  await expect.element(triageTab).toHaveFocus();

  await userEvent.keyboard("{ArrowRight}");
  await expect.element(recentTab).toHaveFocus();
  await assertActiveTabAndPanel(recentTab, [triageTab, historyTab]);

  await userEvent.keyboard("{End}");
  await expect.element(historyTab).toHaveFocus();
  await assertActiveTabAndPanel(historyTab, [triageTab, recentTab]);

  await userEvent.keyboard("{Home}");
  await expect.element(triageTab).toHaveFocus();
  await assertActiveTabAndPanel(triageTab, [recentTab, historyTab]);

  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(historyTab).toHaveFocus();
  await assertActiveTabAndPanel(historyTab, [triageTab, recentTab]);

  // Return to triage and start an in-flight triage decision, then switch tabs
  await userEvent.keyboard("{Home}");
  await expect.element(triageTab).toHaveFocus();
  const pendingDecision = Promise.withResolvers<ReturnType<typeof failed>>();
  channel.send.mockReturnValueOnce(pendingDecision.promise);
  await screen.getByRole("button", { name: "Adopt", exact: true }).click();

  // Triage count drops to 0 while the optimistic decision is still in flight;
  // Recent becomes active, while the triage tabpanel stays mounted (hidden).
  await expect.element(triageTab).not.toBeInTheDocument();
  await assertActiveTabAndPanel(recentTab, [historyTab]);
  const hiddenTriageZone = screen.container.querySelector<HTMLElement>('[data-home-zone="triage"]');
  expect(hiddenTriageZone).not.toBeNull();
  expect(hiddenTriageZone!.getAttribute("role")).toBe("tabpanel");
  expect(hiddenTriageZone!.hidden).toBe(true);

  await act(() => pendingDecision.resolve(AsyncResult.success(undefined) as never));
});

it("Bot Roster popover tablist has accessible name, roving tabIndex, keyboard navigation, and linked tabpanel without breaking search", async () => {
  const registry = AtomRegistry.make();
  const envId = EnvironmentId.make("local");
  const bots: Array<Bot> = ["Alpha", "Beta", "Gamma"].map((name, idx) => {
    const id = BotId.make(`roster-bot-${idx}`);
    return {
      id,
      name,
      avatar: { shape: "blob", color: "green", eyes: "dot" },
      homeProjectId: ProjectId.make(`project:roster-bot-${idx}`),
      conversationThreadId: botConversationThreadId(id, 1),
      modelSelection: { provider: "codex", model: "gpt-5.4" } as never,
      credentialRefs: [],
      allowedTopics: [],
      schedules: [],
      source: { kind: "manual" },
      status: "enabled",
      createdBy: { kind: "user" },
    };
  });
  const shells: Array<BotPresenceThreadShell> = bots.map((bot, idx) => ({
    id: bot.conversationThreadId!,
    projectId: bot.homeProjectId,
    title: `${bot.name} work`,
    deletedAt: null,
    archivedAt: null,
    settledOverride: null,
    itemCount: 2,
    visibleItemCount: 2,
    latestUserMessageAt: now,
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime:
      idx === 0
        ? {
            status: "running",
            activeRunId: RunId.make("run-alpha"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: now,
          }
        : null,
    blockedOnThreadWait: false,
    connectionPhase: undefined,
    remoteWorking: false,
    activityPhase: idx === 0 ? "tool" : null,
    activityLabel: idx === 0 ? "Running checks" : null,
    updatedAt: now,
    lastVisitedAt: now,
  }));

  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <style>{appCss}</style>
      <SidebarProvider>
        <ul style={{ width: "236px", margin: 0, padding: 0 }}>
          <SidebarBotsDock
            bots={bots}
            shells={shells}
            environmentId={envId}
            activeBotId={null}
            activeThreadId={null}
          />
        </ul>
      </SidebarProvider>
    </RegistryContext.Provider>,
  );

  await screen.container.querySelector<HTMLButtonElement>("[data-bot-roster-trigger]")!.click();

  const tablist = page.getByRole("tablist", { name: "Bots (3)" });
  await expect.element(tablist).toBeVisible();

  const allTab = tablist.getByRole("tab", { name: "All", exact: true });
  const runningTab = tablist.getByRole("tab", { name: "Running", exact: true });
  const idleTab = tablist.getByRole("tab", { name: "Idle", exact: true });

  await expect.element(allTab).toHaveAttribute("data-bot-roster-filter", "all");
  await expect.element(runningTab).toHaveAttribute("data-bot-roster-filter", "running");
  await expect.element(idleTab).toHaveAttribute("data-bot-roster-filter", "idle");

  const assertRosterTab = async (
    active: ReturnType<typeof tablist.getByRole>,
    inactive: Array<ReturnType<typeof tablist.getByRole>>,
  ) => {
    await expect.element(active).toHaveAttribute("aria-selected", "true");
    await expect.element(active).toHaveAttribute("tabindex", "0");
    for (const tab of inactive) {
      await expect.element(tab).toHaveAttribute("aria-selected", "false");
      await expect.element(tab).toHaveAttribute("tabindex", "-1");
    }
    const activeEl = active.element();
    const panelId = activeEl.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    const panelEl = document.getElementById(panelId!);
    expect(panelEl).not.toBeNull();
    expect(panelEl!.getAttribute("role")).toBe("tabpanel");
    expect(panelEl!.getAttribute("aria-labelledby")).toBe(activeEl.id);
  };

  await assertRosterTab(allTab, [runningTab, idleTab]);
  await expect.element(page.getByText("Alpha")).toBeVisible();
  await expect.element(page.getByText("Beta")).toBeVisible();

  // Navigate tabs with ArrowRight, End, Home, ArrowLeft
  (allTab.element() as HTMLElement).focus();
  await expect.element(allTab).toHaveFocus();

  await userEvent.keyboard("{ArrowRight}");
  await expect.element(runningTab).toHaveFocus();
  await assertRosterTab(runningTab, [allTab, idleTab]);
  await expect.element(page.getByText("Alpha")).toBeVisible();
  await expect.element(page.getByText("Beta")).not.toBeInTheDocument();

  await userEvent.keyboard("{End}");
  await expect.element(idleTab).toHaveFocus();
  await assertRosterTab(idleTab, [allTab, runningTab]);
  await expect.element(page.getByText("Beta")).toBeVisible();
  await expect.element(page.getByText("Alpha")).not.toBeInTheDocument();

  await userEvent.keyboard("{Home}");
  await expect.element(allTab).toHaveFocus();
  await assertRosterTab(allTab, [runningTab, idleTab]);

  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(idleTab).toHaveFocus();
  await assertRosterTab(idleTab, [allTab, runningTab]);

  await userEvent.keyboard("{Home}");
  await expect.element(allTab).toHaveFocus();
  await assertRosterTab(allTab, [runningTab, idleTab]);

  // Verify search input between TabsList and TabsPanel still filters cleanly
  const search = page.getByRole("searchbox", { name: "Search bots…" });
  await search.fill("Gamma");
  await expect.element(page.getByText("Gamma")).toBeVisible();
  await expect.element(page.getByText("Alpha")).not.toBeInTheDocument();
});

it("BotWorkbench header menu trigger accessible name starts with visible bot name", async () => {
  const envId = EnvironmentId.make("env-workbench-a11y");
  const botId = BotId.make("bot-research");
  const bot: Bot = {
    id: botId,
    name: "Research Bot",
    avatar: { shape: "blob", color: "green", eyes: "dot" },
    homeProjectId: ProjectId.make("project:bot-research"),
    conversationThreadId: null,
    modelSelection: { provider: "codex", model: "gpt-5.4" } as never,
    credentialRefs: [],
    allowedTopics: [],
    schedules: [],
    source: { kind: "manual" },
    status: "enabled",
    createdBy: { kind: "user" },
  };
  using _listSpy = vi
    .spyOn(botEnvironment, "list")
    .mockReturnValue(Atom.make(AsyncResult.success([bot])));
  const registry = AtomRegistry.make();

  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => (
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <BotWorkbench environmentId={envId} botId={botId} selectedThreadId={null} />
        </SidebarProvider>
      </RegistryContext.Provider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });

  await using _screen = await render(<RouterProvider router={router} />);
  const trigger = page.getByRole("button", { name: "Research Bot · Bot actions" });
  await expect.element(trigger).toBeVisible();
  expect(document.querySelector("[data-bot-header-menu-trigger]")?.textContent).toContain(
    "Research Bot",
  );
});

it("lists only this Bot's other open runs in thread details and opens the clicked one", async () => {
  const botId = BotId.make("bot-research");
  const environmentId = EnvironmentId.make("local");
  const conversationId = botConversationThreadId(botId, 1);
  const run = (id: string, overrides: Partial<BotRun> = {}): BotRun => ({
    id: BotRunId.make(id),
    botId,
    trigger: { kind: "topic", topic: "vos.signal", messageId: "m1", seq: 1 },
    input: null,
    templateVersion: null,
    startedAt: now,
    startReceivedAt: null,
    finishReceivedAt: null,
    endedAt: null,
    outcome: { status: "running" },
    outputCount: 0,
    threadId: ThreadId.make(`thread-${id}`),
    threadState: "opened",
    ...overrides,
  });
  const { registry } = setup({
    runs: [
      run("active"),
      run("current", { threadId: conversationId }),
      run("deleted", { threadState: "deleted" }),
      run("other-bot", { botId: BotId.make("bot-other") }),
    ],
  });
  await using screen = await render(
    <RegistryContext value={registry}>
      <BotBackgroundRunsPanel environmentId={environmentId} threadId={conversationId} />
    </RegistryContext>,
  );
  const section = screen.getByRole("region", { name: "Background runs" });
  await expect.element(section).toBeVisible();
  await expect.element(section.getByRole("button", { name: "Run history" })).toBeVisible();
  expect(section.getByRole("listitem").all()).toHaveLength(1);
  await section.getByRole("listitem").getByRole("button").click();
  expect(screen.router?.state.location.pathname).toBe("/bots/local/bot-research");
  expect(screen.router?.state.location.search).toEqual({ threadId: "thread-active" });
});

it("BotManagementDialog status switch announces Enabled or Disabled matching visible label", async () => {
  const envId = EnvironmentId.make("env-manage-a11y");
  const enabledBot: Bot = {
    id: BotId.make("bot-enabled"),
    name: "Alpha Bot",
    avatar: { shape: "blob", color: "green", eyes: "dot" },
    homeProjectId: ProjectId.make("project:bot-enabled"),
    conversationThreadId: null,
    modelSelection: { provider: "codex", model: "gpt-5.4" } as never,
    credentialRefs: [],
    allowedTopics: [],
    schedules: [],
    source: { kind: "manual" },
    status: "enabled",
    createdBy: { kind: "user" },
  };
  const disabledBot: Bot = {
    ...enabledBot,
    id: BotId.make("bot-disabled"),
    name: "Beta Bot",
    homeProjectId: ProjectId.make("project:bot-disabled"),
    status: "disabled",
  };
  using _listSpy = vi
    .spyOn(botEnvironment, "list")
    .mockReturnValue(Atom.make(AsyncResult.success([enabledBot, disabledBot])));
  using _runsSpy = vi
    .spyOn(botEnvironment, "runs")
    .mockReturnValue(Atom.make(AsyncResult.success([])));
  const registry = AtomRegistry.make();
  registry.set(botDialog, {
    view: "manage",
    botId: enabledBot.id,
    templateId: undefined,
    environmentId: envId,
  });

  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => (
      <RegistryContext.Provider value={registry}>
        <style>{appCss}</style>
        <BotManagementDialog />
      </RegistryContext.Provider>
    ),
  });
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/bots",
    component: () => null,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, settingsRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });

  await using _screen = await render(<RouterProvider router={router} />);
  const enabledSwitch = page.getByRole("switch", { name: "Enabled" });
  await expect.element(enabledSwitch).toBeVisible();
  await expect.element(enabledSwitch).toHaveAttribute("aria-checked", "true");

  const dialogPopup = document.querySelector<HTMLElement>('[data-slot="dialog-popup"]')!;
  const dialogPanel = dialogPopup.querySelector<HTMLElement>('[data-slot="dialog-panel"]')!;
  expect(dialogPanel.scrollWidth).toBeLessThanOrEqual(dialogPanel.clientWidth);
  for (const card of dialogPopup.querySelectorAll<HTMLElement>('[data-slot="settings-group"]')) {
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
  }
  expect(dialogPopup.querySelector('[data-bot-tab="models"]')).toBeNull();
  await expect.element(page.getByRole("button", { name: "Models" })).toBeVisible();

  await page.getByRole("button", { name: "Alpha Bot · Manage Bot" }).click();
  await page.getByRole("menuitemradio", { name: /Beta Bot/ }).click();
  const disabledSwitch = page.getByRole("switch", { name: "Disabled" });
  await expect.element(disabledSwitch).toBeVisible();
  await expect.element(disabledSwitch).toHaveAttribute("aria-checked", "false");
});

it("adds, edits and deletes one Schedule without dropping or rewriting the others", async () => {
  setup();
  vi.spyOn(botEnvironment.update, "permissionAtom").mockReturnValue(Atom.make(true));
  const morning = {
    id: ScheduleId.make("schedule-morning"),
    cron: "0 9 * * *",
    prompt: "Morning",
    enabled: true,
    nextDueAt: null,
    lastResult: null,
    precheck: { probeId: "test:ready" },
  };
  const evening = {
    ...morning,
    id: ScheduleId.make("schedule-evening"),
    cron: "0 18 * * *",
    prompt: "Evening",
  };
  const bot: Bot = {
    id: BotId.make("bot-schedules"),
    name: "Planner",
    avatar: { shape: "blob", color: "green", eyes: "dot" },
    homeProjectId: ProjectId.make("project:bot-schedules"),
    conversationThreadId: null,
    modelSelection: { provider: "codex", model: "gpt-5.4" } as never,
    credentialRefs: [],
    allowedTopics: [],
    schedules: [morning, evening],
    source: { kind: "manual" },
    status: "enabled",
    createdBy: { kind: "user" },
  };
  const savedSchedules = () =>
    channel.send.mock.lastCall?.[1] as { input: { patch: { schedules: unknown } } } | undefined;
  await using _screen = await render(
    <>
      <style>{appCss}</style>
      <BotSchedules bot={bot} environmentId={env} />
    </>,
  );

  await page.getByRole("button", { name: "Add schedule" }).click();
  await page.getByLabelText("Cron expression").fill("every day");
  await page.getByLabelText("Prompt").fill("Noon");
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Enter a valid cron expression, such as 0 9 * * *.");
  await expect.element(page.getByRole("button", { name: "Save changes" })).toBeDisabled();
  await page.getByLabelText("Cron expression").fill("0 12 * * *");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.element(page.getByRole("button", { name: "Add schedule" })).toBeVisible();
  const keptMorning = { id: morning.id, cron: morning.cron, prompt: morning.prompt };
  const keptEvening = { id: evening.id, cron: evening.cron, prompt: evening.prompt };
  expect(savedSchedules()?.input.patch.schedules).toEqual([
    keptMorning,
    keptEvening,
    { cron: "0 12 * * *", prompt: "Noon", enabled: true },
  ]);

  await page.getByRole("button", { name: "Edit schedule" }).first().click();
  await page.getByLabelText("Cron expression").fill("30 8 * * *");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.element(page.getByLabelText("Cron expression")).not.toBeInTheDocument();
  expect(savedSchedules()?.input.patch.schedules).toEqual([
    { ...keptMorning, cron: "30 8 * * *", enabled: true },
    keptEvening,
  ]);

  await page.getByRole("button", { name: "Delete schedule" }).first().click();
  const confirm = page.getByRole("alertdialog");
  await confirm.getByRole("button", { name: "Delete schedule" }).click();
  await expect.element(confirm).not.toBeInTheDocument();
  expect(savedSchedules()?.input.patch.schedules).toEqual([keptEvening]);
});

it("lazy-mounts inbox row source lookups only when a row expands", async () => {
  const sourceThread = shell("SourceThread");
  const makeProposal = (index: number, decision: InboxItem["decision"] = null): InboxItem => ({
    message: {
      id: `msg-${index}`,
      seq: 100 - index,
      topic: "refresh.inbox",
      source: { kind: "user" },
      dedupeKey: `p-${index}`,
      createdAt: now,
      payload: {
        title: `Proposal ${index}`,
        detail: `Detail ${index}`,
        basis: `Basis ${index}`,
        proposedAction: `Action ${index}`,
      },
    },
    decision,
  });

  const page1Items = Array.from({ length: 21 }, (_, idx) => makeProposal(idx + 1));
  const page2Items = Array.from({ length: 20 }, (_, idx) => makeProposal(idx + 21));
  const decidedItems = Array.from({ length: 3 }, (_, idx) =>
    makeProposal(idx + 101, { kind: "adopted", at: now }),
  );

  const { ui, sourceSpy, quietThreadShellSpy } = setup({
    items: page1Items,
    projects: [],
    threads: [sourceThread],
    sourceThread,
  });

  const page1Atom = Atom.make(AsyncResult.success<readonly InboxItem[]>(page1Items));
  const page2Atom = Atom.make(AsyncResult.success<readonly InboxItem[]>(page2Items));
  const decidedAtom = Atom.make(AsyncResult.success<readonly InboxItem[]>(decidedItems));
  vi.spyOn(inboxEnvironment, "list").mockImplementation(({ input }) => {
    if (input.state === "decided") return decidedAtom;
    return input.page?.beforeSeq === undefined ? page1Atom : page2Atom;
  });

  type SourceAtom = ReturnType<typeof inboxEnvironment.source>;
  const sourceAtoms = new Map<string, SourceAtom>([
    [
      "msg-1",
      Atom.make(AsyncResult.success({ kind: "thread" as const, threadId: sourceThread.id })),
    ],
    ["msg-2", Atom.make(AsyncResult.success({ kind: "deleted" as const }))],
    ["msg-3", Atom.make(AsyncResult.success({ kind: "forbidden" as const }))],
    ["msg-4", Atom.make(AsyncResult.success({ kind: "none" as const }))],
    ["msg-5", Atom.make(AsyncResult.failure<never, never>(Cause.die("Source RPC failed")))],
    [
      "msg-6",
      Atom.make(AsyncResult.success({ kind: "thread" as const, threadId: sourceThread.id })),
    ],
    [
      "msg-101",
      Atom.make(AsyncResult.success({ kind: "thread" as const, threadId: sourceThread.id })),
    ],
  ]);
  const fallbackSourceAtom: SourceAtom = Atom.make(
    AsyncResult.success({ kind: "thread" as const, threadId: sourceThread.id }),
  );
  sourceSpy.mockImplementation(
    ({ input }) => sourceAtoms.get(input.messageId) ?? fallbackSourceAtom,
  );

  await using screen = await render(ui);
  await expect.element(screen.getByRole("button", { name: "Proposal 1" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Proposal 20" })).toBeVisible();

  expect(sourceSpy).toHaveBeenCalledTimes(0);
  expect(quietThreadShellSpy).toHaveBeenCalledTimes(0);

  // Paginate to page 2 (20 more collapsed rows) and back to page 1.
  await screen.getByRole("button", { name: "Next page", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Proposal 21" })).toBeVisible();
  expect(sourceSpy).toHaveBeenCalledTimes(0);
  expect(quietThreadShellSpy).toHaveBeenCalledTimes(0);

  await screen.getByRole("button", { name: "Previous page", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: "Proposal 1" })).toBeVisible();
  expect(sourceSpy).toHaveBeenCalledTimes(0);
  expect(quietThreadShellSpy).toHaveBeenCalledTimes(0);

  // Expand row 1 (thread outcome with link and ArchiveThreadAction).
  await screen.getByRole("button", { name: "Proposal 1" }).click();
  expect(sourceSpy).toHaveBeenCalledTimes(1);
  expect(sourceSpy).toHaveBeenCalledWith({
    environmentId: env,
    input: { messageId: "msg-1" },
  });
  expect(quietThreadShellSpy).toHaveBeenCalledWith({
    environmentId: env,
    threadId: sourceThread.id,
  });
  await expect
    .element(screen.getByRole("link", { name: "Open source conversation" }))
    .toHaveAttribute("href", "/local/SourceThread");
  await expect
    .element(screen.getByRole("button", { name: "Archive source conversation" }))
    .toBeVisible();

  // Expand rows 2-5 to verify deleted, forbidden, none, and RPC failure outcomes.
  await screen.getByRole("button", { name: "Proposal 2" }).click();
  await expect.element(screen.getByText("The source conversation was deleted.")).toBeVisible();

  await screen.getByRole("button", { name: "Proposal 3" }).click();
  await expect
    .element(screen.getByText("You don't have access to the source conversation."))
    .toBeVisible();

  await screen.getByRole("button", { name: "Proposal 4" }).click();
  await expect.element(screen.getByText("This item has no source conversation.")).toBeVisible();

  await screen.getByRole("button", { name: "Proposal 5" }).click();
  await expect.element(screen.getByText("Could not load the source conversation.")).toBeVisible();

  // Auto-opening a collapsed row via a decision error mounts its source section normally.
  sourceSpy.mockClear();
  channel.send.mockResolvedValueOnce(failed("Decision rejected by server"));
  await screen.getByRole("button", { name: "Adopt", exact: true }).nth(5).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Decision rejected by server");
  expect(sourceSpy).toHaveBeenCalledWith({
    environmentId: env,
    input: { messageId: "msg-6" },
  });

  // History tab collapsed rows also stay unsubscribed until expanded.
  sourceSpy.mockClear();
  quietThreadShellSpy.mockClear();
  await screen.getByRole("tab", { name: "History", exact: true }).click();
  await expect.element(screen.getByRole("button", { name: /Proposal 101/ })).toBeVisible();
  expect(sourceSpy).toHaveBeenCalledTimes(0);
  expect(quietThreadShellSpy).toHaveBeenCalledTimes(0);

  await screen.getByRole("button", { name: /Proposal 101/ }).click();
  expect(sourceSpy).toHaveBeenCalledTimes(1);
  expect(sourceSpy).toHaveBeenCalledWith({
    environmentId: env,
    input: { messageId: "msg-101" },
  });
  await expect
    .element(screen.getByRole("link", { name: "Open source conversation" }))
    .toHaveAttribute("href", "/local/SourceThread");
});

it("BotWorkbench shows live status strip, triggers Run now, prevents draft flash while loading ownership, and supports multiline draft input", async () => {
  const botId = BotId.make("bot-live");
  const runThreadId = ThreadId.make("bg-run-live");
  const bot: Bot = {
    id: botId,
    name: "Ops Bot",
    avatar: { shape: "blob", color: "green", eyes: "dot" },
    homeProjectId: ProjectId.make("bot-home:bot-live"),
    conversationThreadId: null,
    modelSelection: { provider: "codex", model: "gpt-5.4" } as never,
    credentialRefs: [],
    allowedTopics: [],
    schedules: [],
    source: { kind: "manual" },
    status: "enabled",
    createdBy: { kind: "user" },
    mail: {
      mounted: true,
      paused: false,
      tripped: true,
      undeliveredReports: NonNegativeInt.make(0),
    },
  };
  const runningRun: BotRun = {
    id: BotRunId.make("run-live-1"),
    botId,
    trigger: { kind: "schedule", scheduleId: ScheduleId.make("sched-1"), dueAt: now },
    input: "private task context",
    templateVersion: null,
    startedAt: now,
    startReceivedAt: null,
    finishReceivedAt: null,
    endedAt: null,
    outcome: { status: "running" },
    outputCount: 0,
    threadId: runThreadId,
    threadState: "opened",
  };
  const secondRun: BotRun = {
    id: BotRunId.make("run-live-2"),
    botId,
    trigger: { kind: "webhook", taskId: "task-1", deliveryId: "del-1" },
    input: "private event payload",
    templateVersion: null,
    startedAt: now,
    startReceivedAt: null,
    finishReceivedAt: null,
    endedAt: null,
    outcome: { status: "running" },
    outputCount: 0,
    threadId: ThreadId.make("bg-run-live-2"),
    threadState: "opened",
  };
  const { registry } = setup({
    runs: [runningRun, secondRun],
    quietShells: [
      shell("bg-run-live", { title: "Nightly audit" }),
      shell("bg-run-live-2", { title: "Triage webhook" }),
    ],
  });
  using _listSpy = vi
    .spyOn(botEnvironment, "list")
    .mockReturnValue(Atom.make(AsyncResult.success([bot])));
  using _canRunSpy = vi
    .spyOn(botEnvironment.runNow, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _canOpenSpy = vi
    .spyOn(botEnvironment.openConversation, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  using _canUpdateSpy = vi
    .spyOn(botEnvironment.update, "permissionAtom")
    .mockReturnValue(Atom.make(true));

  await using screen = await render(
    <RegistryContext value={registry}>
      <SidebarProvider>
        <BotWorkbench environmentId={env} botId={botId} selectedThreadId={null} />
      </SidebarProvider>
    </RegistryContext>,
  );

  // Live status strip collapses running tasks and alerts into one compact hairline row
  await expect.element(screen.getByText("Nightly audit")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "View", exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect.element(screen.getByText("Delegation paused")).toBeVisible();

  // Clicking +1 reveals all running background runs in a popover
  await screen.getByRole("button", { name: "2 active background runs" }).click();
  await expect.element(page.getByText("Triage webhook")).toBeVisible();
  await userEvent.keyboard("{Escape}");

  // Clicking the compact alert trigger reveals full details and recovery actions
  await screen.getByRole("button", { name: "Delegation paused" }).click();
  await expect.element(page.getByText("Delegated tasks are paused for this Bot.")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Reset", exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");

  // Header menu triggers Run now
  await screen.getByRole("button", { name: "Ops Bot · Bot actions" }).click();
  await page.getByRole("menuitem", { name: "Run now" }).click();
  expect(channel.send).toHaveBeenCalledWith("bots:run-now", {
    environmentId: env,
    input: { botId },
  });

  // Draft stage supports multiline Shift+Enter and Enter submission
  const textbox = screen.getByRole("textbox", { name: "Message Ops Bot" });
  await userEvent.click(textbox);
  await userEvent.type(textbox, "Line 1{Shift>}{Enter}{/Shift}Line 2{Enter}");
  expect(channel.send).toHaveBeenCalledWith(
    "bots:open-conversation",
    expect.objectContaining({
      environmentId: env,
      input: expect.objectContaining({
        botId,
        initialMessage: expect.objectContaining({ text: "Line 1\nLine 2" }),
      }),
    }),
  );
});

it("BotWorkbench renders loading state instead of flashing BotDraftStage while verifying ownership", async () => {
  const botId = BotId.make("bot-loading");
  const bot: Bot = {
    id: botId,
    name: "Check Bot",
    avatar: { shape: "blob", color: "blue", eyes: "dot" },
    homeProjectId: ProjectId.make("bot-home:bot-loading"),
    conversationThreadId: null,
    modelSelection: { provider: "codex", model: "gpt-5.4" } as never,
    credentialRefs: [],
    allowedTopics: [],
    schedules: [],
    source: { kind: "manual" },
    status: "enabled",
    createdBy: { kind: "user" },
  };
  const { registry } = setup();
  using _listSpy = vi
    .spyOn(botEnvironment, "list")
    .mockReturnValue(Atom.make(AsyncResult.success([bot])));
  using _threadsSpy = vi
    .spyOn(botEnvironment, "listThreads")
    .mockReturnValue(Atom.make(AsyncResult.initial()));
  using _runsSpy = vi
    .spyOn(botEnvironment, "runs")
    .mockReturnValue(Atom.make(AsyncResult.initial()));

  await using screen = await render(
    <RegistryContext value={registry}>
      <SidebarProvider>
        <BotWorkbench
          environmentId={env}
          botId={botId}
          selectedThreadId={ThreadId.make("unloaded-bg-thread")}
        />
      </SidebarProvider>
    </RegistryContext>,
  );

  await expect.element(screen.getByRole("status")).toBeVisible();
  expect(document.querySelector("[data-bot-draft-stage]")).toBeNull();
});

it("BotHome displays AGENTS.md, HEARTBEAT.md, .agents/skills/, MEMORY.md, and memory/ badges", async () => {
  const botId = BotId.make("bot-home-badges");
  const bot: Bot = {
    id: botId,
    name: "Home Bot",
    avatar: { shape: "blob", color: "green", eyes: "dot" },
    homeProjectId: ProjectId.make("bot-home:bot-home-badges"),
    conversationThreadId: null,
    modelSelection: { provider: "codex", model: "gpt-5.4" } as never,
    credentialRefs: [],
    allowedTopics: [],
    schedules: [],
    source: { kind: "manual" },
    status: "enabled",
    createdBy: { kind: "user" },
  };
  const { registry } = setup();
  using _memorySpy = vi.spyOn(botEnvironment, "memory").mockReturnValue(
    Atom.make(
      AsyncResult.success({
        facts: [],
        residentChars: 0,
        residentBudget: 2000,
      }),
    ),
  );

  await using screen = await render(
    <RegistryContext value={registry}>
      <BotHome bot={bot} environmentId={env} />
    </RegistryContext>,
  );

  for (const badge of ["AGENTS.md", "HEARTBEAT.md", ".agents/skills/", "MEMORY.md", "memory/"]) {
    await expect.element(screen.getByText(badge, { exact: true })).toBeVisible();
  }
});

it("localizes botRunTitle thread shells in Chinese via gt-react getMessages", async () => {
  const { getLocale, getMessages, onLocaleChange, setLocale } = await import("gt-react");
  const { createLocalizedMessageResolverAtom } =
    await import("@t3tools/client-runtime/state/threads");
  const { presentThreadShell } = await import("@t3tools/client-runtime/state/models");
  const { ProviderInstanceId } = await import("@t3tools/contracts/providerInstance");
  const DateTime = await import("effect/DateTime");
  await setLocale("zh");
  onTestFinished(async () => {
    await setLocale("en");
  });
  const t0 = DateTime.makeUnsafe("2026-12-30T03:00:00.000Z");
  const rawShell = {
    createdBy: "system" as const,
    creationSource: "server" as const,
    id: ThreadId.make("bot-run-zh-repro"),
    projectId: ProjectId.make("bot-home:repro"),
    title: "Background run · 3:00 AM",
    botRunTitle: {
      kind: "background" as const,
      startedAt: "2026-12-30T03:00:00.000Z",
      count: 1,
    },
    providerInstanceId: ProviderInstanceId.make("codex-default"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex-default"), model: "gpt-5.4" },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    branch: null,
    worktreePath: null,
    lineage: {
      rootThreadId: ThreadId.make("bot-run-zh-repro"),
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestRunStopRequested: false,
    latestRunBackgroundWake: false,
    latestRunQuiet: false,
    latestRunPermissionDenied: false,
    activeRunId: null,
    activityRunStartedAt: null,
    activityRunStatus: null,
    blockedOnThreadWait: false,
    status: "idle" as const,
    lastError: null,
    lastErrorClass: null,
    lastErrorCode: null,
    usageLimitResetAt: null,
    pendingRuntimeRequest: null,
    pendingGuestMessageCount: 0,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    latestUserAuthoredMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    goal: null,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: t0,
    updatedAt: t0,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    unsettledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    limitRecovery: null,
    pinnedAt: null,
    autoSettleDisabledAt: null,
    pinOrderKey: null,
    activeOrderKey: "a",
    activeOrderAt: t0,
    lastResultAt: null,
    lastVisitedAt: null,
    opens: null,
    titleRegeneration: null,
    lastTitleRegeneration: null,
    deletedAt: null,
  };
  expect(presentThreadShell(env, rawShell).title).toBe("Background run · 3:00 AM");
  const registry = AtomRegistry.make();
  const messagesAtom = createLocalizedMessageResolverAtom({
    getLocale,
    getMessages,
    onLocaleChange,
  });
  const dispose = registry.mount(messagesAtom);
  onTestFinished(() => {
    dispose();
    registry.dispose();
  });
  await vi.waitFor(() => {
    expect(registry.get(messagesAtom)?.locale).toBe("zh");
  });
  const resolved = registry.get(messagesAtom);
  expect(presentThreadShell(env, rawShell, null, resolved?.resolve).title).toMatch(/^后台运行 · /);
});

it("renders pinned Bot cards with delegated Refresh session counts and zero redundant copy across states and locales", async () => {
  const { setLocale } = await import("gt-react");
  const { projectBotPresence } = await import("@t3tools/client-runtime/state/bots");
  const { botHomeProjectId } = await import("@t3tools/contracts/bots");

  onTestFinished(async () => {
    await setLocale("en");
    appAtomRegistry.set(botBoardDialog, null);
    appAtomRegistry.set(botDialog, null);
    const { useUiStateStore } = await import("../uiStateStore");
    useUiStateStore.setState({ acknowledgedBotPendingRunIds: [] });
  });

  const workProjectId = ProjectId.make("project-work");
  const makePinnedBot = (
    id: string,
    name: string,
    pinnedAt: string,
    overrides: Partial<Bot> = {},
  ): Bot => {
    const botId = BotId.make(id);
    return {
      id: botId,
      name,
      avatar: { shape: "blob", color: "violet", eyes: "dot", accessory: "quill" },
      homeProjectId: botHomeProjectId(botId),
      conversationThreadId: botConversationThreadId(botId, 1),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      credentialRefs: [],
      allowedTopics: [],
      schedules: [],
      source: { kind: "manual" },
      status: "enabled",
      createdBy: { kind: "user" },
      pinnedAt: IsoDateTime.make(pinnedAt),
      ...overrides,
    };
  };

  const makeBotShell = (
    id: ThreadId,
    projectId: ProjectId,
    overrides: Partial<BotPresenceThreadShell> = {},
  ): BotPresenceThreadShell => ({
    id,
    projectId,
    title: String(id),
    deletedAt: null,
    archivedAt: null,
    settledOverride: null,
    itemCount: 2,
    visibleItemCount: 2,
    latestUserMessageAt: now,
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    blockedOnThreadWait: false,
    connectionPhase: undefined,
    remoteWorking: false,
    activityPhase: null,
    activityLabel: null,
    updatedAt: now,
    lastVisitedAt: now,
    ...overrides,
  });

  const runningRuntime = {
    status: "running" as const,
    activeRunId: RunId.make("run-active"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: now,
  };

  const sessionAssigned1 = ThreadId.make("assigned-session-1");
  const sessionAssigned2 = ThreadId.make("assigned-session-2");
  const sessionUntitled = ThreadId.make("assigned-session-untitled");

  const botIdle = makePinnedBot("bot-idle", "IdleBot", "2026-12-01T01:00:00.000Z");
  const botSelfCmd = makePinnedBot("bot-self-cmd", "SelfCmdBot", "2026-12-01T02:00:00.000Z");
  const botAssignedOne = makePinnedBot(
    "bot-assigned-one",
    "AssignedBot",
    "2026-12-01T03:00:00.000Z",
    {
      assignedThreadIds: [sessionAssigned1],
    },
  );
  const botAssignedUntitled = makePinnedBot(
    "bot-assigned-untitled",
    "UntitledBot",
    "2026-12-01T04:00:00.000Z",
    { assignedThreadIds: [sessionUntitled] },
  );
  const botNeedsAttentionAndAssigned = makePinnedBot("bot-ceo", "CEO", "2026-12-01T05:00:00.000Z", {
    assignedThreadIds: [sessionAssigned2],
  });
  const botHealthErr = makePinnedBot("bot-health", "HealthBot", "2026-12-01T06:00:00.000Z", {
    mail: {
      mounted: true,
      paused: false,
      tripped: true,
      undeliveredReports: NonNegativeInt.make(0),
    },
  });

  const shells: BotPresenceThreadShell[] = [
    makeBotShell(botIdle.conversationThreadId!, botIdle.homeProjectId),
    makeBotShell(botSelfCmd.conversationThreadId!, botSelfCmd.homeProjectId, {
      runtime: runningRuntime,
      activityPhase: "tool",
      activityLabel: "git status",
    }),
    makeBotShell(botAssignedOne.conversationThreadId!, botAssignedOne.homeProjectId),
    makeBotShell(sessionAssigned1, workProjectId, {
      title: "Fix login timeout",
      runtime: runningRuntime,
      updatedAt: "2026-12-01T12:10:00.000Z",
    }),
    makeBotShell(botAssignedUntitled.conversationThreadId!, botAssignedUntitled.homeProjectId),
    makeBotShell(sessionUntitled, workProjectId, {
      title: "   ",
      runtime: runningRuntime,
    }),
    makeBotShell(
      botNeedsAttentionAndAssigned.conversationThreadId!,
      botNeedsAttentionAndAssigned.homeProjectId,
      {
        runtime: runningRuntime,
        activityPhase: "thinking",
        latestUserMessageAt: "2026-12-01T07:00:00.000Z",
        lastVisitedAt: "2026-12-01T07:30:00.000Z",
      },
    ),
    makeBotShell(sessionAssigned2, workProjectId, {
      title: "Ship release",
      runtime: runningRuntime,
      updatedAt: "2026-12-01T12:15:00.000Z",
    }),
    makeBotShell(botHealthErr.conversationThreadId!, botHealthErr.homeProjectId),
  ];

  const runningRuns: ReadonlyArray<
    Pick<BotRun, "id" | "botId" | "threadId" | "startedAt" | "outcome">
  > = [
    {
      id: BotRunId.make("run-self-bg"),
      botId: botSelfCmd.id,
      threadId: null,
      startedAt: IsoDateTime.make("2026-12-01T08:00:00.000Z"),
      outcome: { status: "running" },
    },
    {
      id: BotRunId.make("run-ceo-pending"),
      botId: botNeedsAttentionAndAssigned.id,
      threadId: null,
      startedAt: IsoDateTime.make("2026-12-01T08:05:00.000Z"),
      outcome: { status: "errored", reason: "Precheck failed" },
    },
  ];

  const { registry } = setup();
  const bots = [
    botIdle,
    botSelfCmd,
    botAssignedOne,
    botAssignedUntitled,
    botNeedsAttentionAndAssigned,
    botHealthErr,
  ];
  const projection = projectBotPresence({ bots, shells, runningRuns });

  await using screen = await render(
    <RegistryContext value={registry}>
      <SidebarProvider>
        <div style={{ width: 240 }}>
          <SidebarPinnedBots
            environmentId={env}
            pinned={projection.pinned}
            shells={shells}
            activeBotId={null}
          />
        </div>
      </SidebarProvider>
    </RegistryContext>,
  );

  // 1. Self-running command + own bot_run does NOT show assigned running count badge.
  const selfCard = screen.container.querySelector('[data-pinned-bot="bot-self-cmd"]')!;
  expect(selfCard.querySelector("[data-pinned-bot-running-count]")).toBeNull();
  expect(selfCard.textContent).toContain("Running tool");
  expect(selfCard.textContent).not.toContain("1 running");

  // 2. Assigned Refresh session with title: header count + session title, zero duplicate running text.
  const assignedCard = screen.container.querySelector('[data-pinned-bot="bot-assigned-one"]')!;
  expect(assignedCard.querySelector("[data-pinned-bot-running-count]")?.textContent).toBe(
    "1 running",
  );
  expect(assignedCard.textContent).toContain("Fix login timeout");
  expect(assignedCard.textContent).not.toContain("Background tasks in progress");
  await page
    .elementLocator(
      assignedCard.querySelector('[data-pinned-bot-board-trigger="bot-assigned-one"]')!,
    )
    .click();
  expect(appAtomRegistry.get(botBoardDialog)).toEqual({
    environmentId: env,
    botId: botAssignedOne.id,
  });

  // 3. Untitled assigned Refresh session: single subtitle count, header count omitted.
  const untitledCard = screen.container.querySelector('[data-pinned-bot="bot-assigned-untitled"]')!;
  expect(untitledCard.querySelector("[data-pinned-bot-running-count]")).toBeNull();
  expect(untitledCard.textContent).toContain("1 assigned session running");

  // 4. Needs attention (pendingRun) + 1 assigned Refresh session running: compact 2-row card, zero redundancy.
  const ceoCard = screen.container.querySelector('[data-pinned-bot="bot-ceo"]')!;
  expect(ceoCard.querySelector("[data-pinned-bot-running-count]")?.textContent).toBe("1 running");
  expect(ceoCard.textContent).toContain("Needs attention");
  expect(
    ceoCard.querySelector('[data-pending-run="run-ceo-pending"]')?.getAttribute("aria-label"),
  ).toContain("Needs attention");
  expect(ceoCard.textContent).not.toContain("Background tasks in progress");
  await page.elementLocator(ceoCard.querySelector('[data-pending-run="run-ceo-pending"]')!).click();
  expect(appAtomRegistry.get(botDialog)).toMatchObject({
    view: "manage",
    botId: botNeedsAttentionAndAssigned.id,
    tab: "runs",
    runId: BotRunId.make("run-ceo-pending"),
  });
  const { useUiStateStore } = await import("../uiStateStore");
  expect(useUiStateStore.getState().acknowledgedBotPendingRunIds).toContain("run-ceo-pending");

  // Re-projecting with the acknowledged run ID clears the stale red exclamation immediately.
  const clearedProjection = projectBotPresence({
    bots: [botNeedsAttentionAndAssigned],
    shells,
    runningRuns,
    acknowledgedPendingRunIds: new Set(useUiStateStore.getState().acknowledgedBotPendingRunIds),
  });
  expect(clearedProjection.pinned[0]?.pendingRun).toBeUndefined();

  // 5. Health error appears once in primary line, not duplicated.
  const healthCard = screen.container.querySelector('[data-pinned-bot="bot-health"]')!;
  expect(healthCard.querySelectorAll("[data-pinned-bot-health-error]")).toHaveLength(1);
  expect(healthCard.textContent).toContain("Delegated tasks paused after error");

  // 6. Chinese locale renders clean localized copy without duplication.
  await setLocale("zh");
  await vi.waitFor(() => {
    expect(ceoCard.querySelector("[data-pinned-bot-running-count]")?.textContent).toBe(
      "1 个运行中",
    );
    expect(ceoCard.textContent).toContain("需要处理");
    expect(
      ceoCard.querySelector('[data-pending-run="run-ceo-pending"]')?.getAttribute("aria-label"),
    ).toContain("需要处理");
    expect(untitledCard.textContent).toContain("1 个指派会话运行中");
  });
  await setLocale("en");
});

it("routes pinned Bot card, 3D avatar, and unpinned Bot dock/triage always to main conversation while isolating avatar pointerdown from sidebar drag", async () => {
  const makeTestBot = (id: string, name: string, overrides: Partial<Bot> = {}): Bot => {
    const botId = BotId.make(id);
    return {
      id: botId,
      name,
      avatar: { shape: "blob", color: "blue", eyes: "dot" },
      homeProjectId: botHomeProjectId(botId),
      conversationThreadId: botConversationThreadId(botId, 1),
      modelSelection: { provider: "codex", model: "gpt-5.4" } as never,
      credentialRefs: [],
      allowedTopics: [],
      schedules: [],
      source: { kind: "manual" },
      status: "enabled",
      createdBy: { kind: "user" },
      ...overrides,
    };
  };
  const pinnedBot = makeTestBot("bot-pinned-main", "PinnedOps", {
    pinnedAt: IsoDateTime.make("2026-12-01T01:00:00.000Z"),
  });
  const dockBot = makeTestBot("bot-dock-main", "DockWatcher");
  const bgRunPinned = ThreadId.make("bg-run-pinned-unseen");
  const bgRunDock = ThreadId.make("bg-run-dock-unseen");

  const makeShell = (
    id: ThreadId,
    projectId: ProjectId,
    overrides: Partial<EnvironmentThreadShell> = {},
  ) =>
    shell(id, {
      projectId,
      latestRun: {
        runId: RunId.make(`run-${id}`),
        status: "completed",
        assistantMessageId: null,
        requestedAt: now,
        startedAt: now,
        completedAt: "2026-12-01T12:10:00.000Z",
      },
      lastVisitedAt: "2026-12-01T11:00:00.000Z",
      ...overrides,
    });

  const shells = [
    makeShell(pinnedBot.conversationThreadId!, pinnedBot.homeProjectId, {
      lastVisitedAt: "2026-12-01T12:15:00.000Z",
    }),
    makeShell(bgRunPinned, pinnedBot.homeProjectId),
    makeShell(dockBot.conversationThreadId!, dockBot.homeProjectId, {
      lastVisitedAt: "2026-12-01T12:15:00.000Z",
    }),
    makeShell(bgRunDock, dockBot.homeProjectId),
  ];

  const { registry } = setup();
  using _canOpenSpy = vi
    .spyOn(botEnvironment.openConversation, "permissionAtom")
    .mockReturnValue(Atom.make(true));

  const bots = [pinnedBot, dockBot];
  const projection = projectBotPresence({ bots, shells });
  let parentPointerDownCount = 0;

  await using screen = await render(
    <RegistryContext value={registry}>
      <SidebarProvider>
        <div
          style={{ width: 240 }}
          onPointerDown={() => {
            parentPointerDownCount += 1;
          }}
        >
          <SidebarPinnedBots
            environmentId={env}
            pinned={projection.pinned}
            shells={shells}
            activeBotId={null}
          />
          <ul>
            <SidebarBotsDock
              bots={bots}
              shells={shells}
              projection={projection}
              environmentId={env}
              activeBotId={null}
              activeThreadId={null}
            />
          </ul>
        </div>
      </SidebarProvider>
    </RegistryContext>,
  );

  // Clicking the 3D avatar opens the Bot's main conversation (no ?threadId=) and blocks pointerdown bubbling to sidebar drag.
  const avatarButton = screen.container.querySelector(
    '[data-pinned-bot="bot-pinned-main"] [data-bot-avatar-3d]',
  )!;
  await page.elementLocator(avatarButton).click();
  expect(parentPointerDownCount).toBe(0);
  expect(screen.router?.state.location.pathname).toBe(`/bots/${env}/${pinnedBot.id}`);
  expect(screen.router?.state.location.search).toEqual({});

  // Clicking the unpinned Bot triage row also opens its main conversation (never the background run thread).
  const triageButton = screen.container.querySelector(
    '[data-bot-triage-row="bot-dock-main"] button',
  )!;
  await page.elementLocator(triageButton).click();
  expect(screen.router?.state.location.pathname).toBe(`/bots/${env}/${dockBot.id}`);
  expect(screen.router?.state.location.search).toEqual({});
});

it("BotWorkbench renders background run log badge and follow-up composer that routes instructions back to main conversation", async () => {
  const botId = BotId.make("bot-followup");
  const runThreadId = ThreadId.make("bg-run-finished-1");
  const homeProjectId = botHomeProjectId(botId);
  const bot: Bot = {
    id: botId,
    name: "Patrol Bot",
    avatar: { shape: "blob", color: "blue", eyes: "dot" },
    homeProjectId,
    conversationThreadId: botConversationThreadId(botId, 1),
    modelSelection: { provider: "codex", model: "gpt-5.4" } as never,
    credentialRefs: [],
    allowedTopics: [],
    schedules: [],
    source: { kind: "manual" },
    status: "enabled",
    createdBy: { kind: "user" },
  };
  const finishedRun: BotRun = {
    id: BotRunId.make("run-finished-1"),
    botId,
    trigger: { kind: "schedule", scheduleId: ScheduleId.make("sched-patrol"), dueAt: now },
    input: null,
    templateVersion: null,
    startedAt: now,
    startReceivedAt: now,
    finishReceivedAt: now,
    endedAt: now,
    outcome: { status: "succeeded", summary: "Found 2 stale branches" },
    outputCount: 0,
    threadId: runThreadId,
    threadState: "opened",
  };
  const { registry } = setup({
    runs: [finishedRun],
    quietShells: [
      shell(bot.conversationThreadId!, { projectId: homeProjectId, title: "Patrol Bot" }),
      shell(runThreadId, { projectId: homeProjectId, title: "Nightly branch patrol" }),
    ],
  });
  using _listSpy = vi
    .spyOn(botEnvironment, "list")
    .mockReturnValue(Atom.make(AsyncResult.success([bot])));
  using _canOpenSpy = vi
    .spyOn(botEnvironment.openConversation, "permissionAtom")
    .mockReturnValue(Atom.make(true));

  await using screen = await render(
    <RegistryContext value={registry}>
      <SidebarProvider>
        <BotWorkbench environmentId={env} botId={botId} selectedThreadId={runThreadId} />
      </SidebarProvider>
    </RegistryContext>,
  );

  // Header shows explicit Background run log badge; footer offers native follow-up composer.
  await expect
    .element(page.elementLocator(screen.container.querySelector("[data-bot-run-log-badge]")!))
    .toHaveTextContent("Background run log");
  const followUpForm = screen.container.querySelector("[data-bot-run-followup-form]")!;
  expect(followUpForm).not.toBeNull();
  const textarea = followUpForm.querySelector("textarea")!;
  await userEvent.click(page.elementLocator(textarea));
  await userEvent.type(page.elementLocator(textarea), "Clean up both branches{Enter}");

  expect(channel.send).toHaveBeenCalledWith(
    "bots:open-conversation",
    expect.objectContaining({
      environmentId: env,
      input: expect.objectContaining({
        botId,
        initialMessage: expect.objectContaining({
          text: expect.stringContaining("Nightly branch patrol"),
        }),
      }),
    }),
  );
  expect(channel.send).toHaveBeenCalledWith(
    "bots:open-conversation",
    expect.objectContaining({
      input: expect.objectContaining({
        initialMessage: expect.objectContaining({
          text: expect.stringContaining("Clean up both branches"),
        }),
      }),
    }),
  );
  expect(screen.router?.state.location.pathname).toBe(`/bots/${env}/${botId}`);
  expect(screen.router?.state.location.search).toEqual({});
});

it("InboxConversationCard renders proposedAction, supports adopt/reject, enforces permissions, and locks decided state", async () => {
  const { setLocale } = await import("gt-react");
  onTestFinished(async () => {
    await setLocale("en");
  });
  vi.restoreAllMocks();
  channel.send.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  const permissionSpy = vi
    .spyOn(inboxEnvironment.decide, "permissionAtom")
    .mockReturnValue(Atom.make(true));
  const registry = AtomRegistry.make();
  onTestFinished(() => registry.dispose());
  const inboxThreadId = ThreadId.make("inbox-thread");
  const renderCard = (item: InboxItem, locale?: string) =>
    render(
      <RegistryContext value={registry}>
        <InboxConversationCard environmentId={env} item={item} threadId={inboxThreadId} />
      </RegistryContext>,
      locale === undefined ? undefined : { locale },
    );
  const pendingItem: InboxItem = {
    ...proposal,
    message: {
      ...proposal.message,
      source: {
        kind: "bot_run",
        botRunId: BotRunId.make("inbox-run"),
        botId: BotId.make("inbox-bot"),
      },
      payload: {
        title: "Ship update",
        detail: "Send the release",
        basis: "All checks pass",
        proposedAction: "Publish release 1.2.3",
      },
    },
  };

  await using screen = await renderCard(pendingItem);
  expect(
    screen.container
      .querySelector('[data-inbox-card="proposal"]')
      ?.getAttribute("data-inbox-status"),
  ).toBe("pending");
  await expect.element(screen.getByText("Publish release 1.2.3")).toBeVisible();
  await expect.element(screen.getByText("Show details")).toBeVisible();
  expect(screen.getByText("Publish release 1.2.3").elements()).toHaveLength(1);

  await screen.getByRole("button", { name: "Adopt", exact: true }).click();
  expect(channel.send).toHaveBeenLastCalledWith(inboxEnvironment.decide.label, {
    environmentId: env,
    input: { messageId: "proposal", decision: { kind: "adopted" } },
  });

  await screen.getByRole("button", { name: "Reject", exact: true }).click();
  const confirmReject = screen.getByRole("button", { name: "Confirm reject", exact: true });
  await confirmReject.click();
  expect(channel.send).toHaveBeenCalledTimes(1);
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Enter a reason to reject this item.");
  await screen.getByRole("button", { name: "Out of scope", exact: true }).click();
  await confirmReject.click();
  expect(channel.send).toHaveBeenCalledTimes(2);
  expect(channel.send).toHaveBeenLastCalledWith(inboxEnvironment.decide.label, {
    environmentId: env,
    input: {
      messageId: "proposal",
      decision: { kind: "rejected", reasonCode: "out_of_scope", reason: "" },
    },
  });

  await expect.element(screen.getByRole("button", { name: "Adopt", exact: true })).toBeVisible();
  const refreshSpy = vi.spyOn(appAtomRegistry, "refresh").mockImplementation(() => {});
  channel.send.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail({ _tag: "AlreadyDecidedError" })),
  );
  await screen.getByRole("button", { name: "Adopt", exact: true }).click();
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("This item was already decided.");
  expect(refreshSpy).toHaveBeenCalledWith(
    inboxEnvironment.forThread({ environmentId: env, input: { threadId: inboxThreadId } }),
  );
  await expect.element(screen.getByRole("button", { name: "Adopt", exact: true })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Reject", exact: true })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Dismiss", exact: true })).toBeDisabled();
  refreshSpy.mockRestore();

  permissionSpy.mockReturnValue(Atom.make(false));
  {
    await using disabledScreen = await renderCard(pendingItem);
    await expect
      .element(disabledScreen.getByRole("button", { name: "Adopt", exact: true }))
      .toBeDisabled();
    await expect
      .element(disabledScreen.getByRole("button", { name: "Reject", exact: true }))
      .toBeDisabled();
    await expect
      .element(disabledScreen.getByRole("button", { name: "Dismiss", exact: true }))
      .toBeDisabled();
  }
  permissionSpy.mockReturnValue(Atom.make(true));

  const adoptedItem: InboxItem = { ...pendingItem, decision: { kind: "adopted", at: now } };
  await using adoptedScreen = await renderCard(adoptedItem);
  const adoptedCard = adoptedScreen.container.querySelector('[data-inbox-card="proposal"]')!;
  expect(adoptedCard.getAttribute("data-inbox-status")).toBe("adopted");
  expect(adoptedCard.querySelector('[data-slot="badge"]')?.textContent).toBe("Adopted");
  expect(adoptedCard.querySelector("p")?.textContent).toContain("Adopted");
  await expect
    .element(adoptedScreen.getByRole("button", { name: "Adopt", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(adoptedScreen.getByRole("button", { name: "Reject", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(adoptedScreen.getByRole("button", { name: "Dismiss", exact: true }))
    .not.toBeInTheDocument();

  {
    const rowContext = { activeThreadEnvironmentId: env } as ComponentProps<
      typeof TimelineRowCtx
    >["value"];
    const latest = { ...pendingItem, message: { ...pendingItem.message, id: "retry", seq: 2 } };
    await using foldedScreen = await render(
      <RegistryContext value={registry}>
        <TimelineRowCtx value={rowContext}>
          <InboxCardTimelineRow item={latest} earlier={[adoptedItem]} threadId={inboxThreadId} />
        </TimelineRowCtx>
      </RegistryContext>,
    );
    const cards = () => foldedScreen.container.querySelectorAll("[data-inbox-card]");
    expect(cards()).toHaveLength(1);
    await foldedScreen.getByRole("button", { name: "Earlier decisions 1" }).click();
    expect(cards()).toHaveLength(2);
    await foldedScreen.getByRole("button", { name: "Earlier decisions 1" }).click();
    expect(cards()).toHaveLength(1);
  }

  const rejectedItem: InboxItem = {
    ...pendingItem,
    message: { ...pendingItem.message, id: "rejected-proposal", seq: 2 },
    decision: {
      kind: "rejected",
      reasonCode: "out_of_scope",
      reason: "Not this quarter",
      at: now,
    },
  };
  await using rejectedScreen = await renderCard(rejectedItem);
  const rejectedCard = rejectedScreen.container.querySelector(
    '[data-inbox-card="rejected-proposal"]',
  )!;
  expect(rejectedCard.getAttribute("data-inbox-status")).toBe("rejected");
  expect(rejectedCard.querySelector('[data-slot="badge"]')?.textContent).toBe("Rejected");
  expect(rejectedCard.textContent).toContain("Out of scope");
  expect(rejectedCard.textContent).toContain("Not this quarter");
  await expect
    .element(rejectedScreen.getByRole("button", { name: "Adopt", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(rejectedScreen.getByRole("button", { name: "Reject", exact: true }))
    .not.toBeInTheDocument();
  await expect
    .element(rejectedScreen.getByRole("button", { name: "Dismiss", exact: true }))
    .not.toBeInTheDocument();

  await using zhScreen = await renderCard(pendingItem, "zh");
  await expect.element(zhScreen.getByText("待决定", { exact: true })).toBeVisible();
  await expect.element(zhScreen.getByText("建议动作", { exact: true })).toBeVisible();
  await expect.element(zhScreen.getByRole("button", { name: "采纳", exact: true })).toBeVisible();
  await expect.element(zhScreen.getByRole("button", { name: "驳回", exact: true })).toBeVisible();
  await expect.element(zhScreen.getByRole("button", { name: "忽略", exact: true })).toBeVisible();
});
