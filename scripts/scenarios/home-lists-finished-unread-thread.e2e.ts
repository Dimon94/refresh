import { expect } from "e2e";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

test(
  "Home lists a thread that finished unread until it is marked read",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const read = await t3.thread({ project, title: "Already read", messages: ["first"] });
    const finished = await t3.thread({ project, title: "Finished work", messages: ["first"] });
    await t3.open(read);
    await expect(screen.getByText("Already read").first()).toBeVisible();
    await t3.open(finished);
    await expect(screen.getByText("Finished work").first()).toBeVisible();
    await t3.open("/");
    await app.screenshot("before");

    const { cli } = makeState(T3_HOME);
    await runPromise(cli(["thread", "send", finished.threadId, "second", "--wait", "--json"]));

    await expect(screen.getByRole("tab", /Needs attention/)).toBeVisible();
    const panel = screen.getByRole("tabpanel");
    await expect(panel.getByText("Finished work")).toBeVisible();
    await expect(panel.getByText("Already read")).toBeHidden();
    await app.screenshot("finished");
    await panel.getByRole("button", "Mark read").click();
    await expect(screen.getByRole("tab", /Needs attention/)).toBeHidden();
    await app.screenshot("read");
  },
);
