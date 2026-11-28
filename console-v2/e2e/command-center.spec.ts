import type { BrowserContext, Page } from "@playwright/test";
import { expect, test } from "./platform";

async function go(page: Page, name: string) {
  const toggle = page.getByRole("button", { name: "Open navigation" });
  if (await toggle.isVisible()) await toggle.click();
  await page.getByRole("navigation", { name: "Workspace" }).getByRole("button", { name, exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true, level: 1 })).toBeVisible();
}

async function signIn(page: Page, url: string, token: string) {
  await page.goto(url);
  await page.getByLabel("Workspace access token").fill(token);
  await page.getByRole("button", { name: "Open workspace" }).click();
  await expect(page.getByRole("heading", { name: "Mission Control", exact: true })).toBeVisible();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
}

async function openConversation(page: Page, objective: string, review = false) {
  await go(page, "Conversations");
  await page.getByRole("textbox", { name: "Message the orchestrator" }).fill(objective);
  if (review) await page.getByRole("checkbox", { name: "Require approval" }).check();
  await page.getByRole("button", { name: "Send objective" }).click();
  await expect(page.getByText("Objective submitted.", { exact: true })).toBeVisible();
}

async function authenticated(context: BrowserContext, url: string) {
  return context.request.get(url + "/api/v2/snapshot").then((res) => res.json());
}

test("research workflow survives browser close and API restart with approval, correction, and a verified download", async ({ context, page, platform }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await signIn(page, platform.url, platform.token);
  await page.getByRole("button", { name: "Install research team" }).click();
  await expect(page.getByRole("button", { name: /Planning agent/ })).toBeVisible();
  const objective = "Prepare an evidence provenance briefing. <img src=x onerror=alert(1)>";
  await openConversation(page, objective, true);
  await expect(page.getByText("The objective is ready for approval.", { exact: false })).toBeVisible();
  await expect(page.locator(".message-body img")).toHaveCount(0);
  await go(page, "Approvals");
  await page.getByRole("button", { name: "Inspect request" }).click();
  await expect(page.getByRole("heading", { name: "Exact requested operation" })).toBeVisible();
  await expect(page.getByText("start_workflow", { exact: true }).first()).toBeVisible();
  await expect.poll(async () => (await authenticated(context, platform.url)).attempts.length).toBe(0);
  await page.getByRole("button", { name: "Approve exact operation" }).click();
  await expect(page.getByRole("dialog").getByText("Approved", { exact: true }).first()).toBeVisible();
  await expect.poll(async () => (await authenticated(context, platform.url)).attempts.some((attempt: { status: string }) => attempt.status === "running")).toBe(true);
  await page.close();
  await platform.restartControl();
  const reopened = await context.newPage();
  reopened.on("pageerror", (error) => errors.push(error.message));
  await reopened.goto(platform.url);
  await expect(reopened.getByRole("heading", { name: "Mission Control", exact: true })).toBeVisible();
  await expect.poll(async () => (await authenticated(context, platform.url)).runs[0]?.status).toBe("completed");
  await expect(reopened.getByText("Review rejected", { exact: true })).toBeVisible();
  await go(reopened, "Conversations");
  await reopened.getByRole("button", { name: "research-brief.md", exact: true }).click();
  await expect(reopened.getByRole("dialog").getByText("Accepted", { exact: true })).toBeVisible();
  await reopened.getByRole("button", { name: "Read preview" }).click();
  await expect(reopened.getByRole("heading", { name: "Approved sources" })).toBeVisible();
  const download = reopened.waitForEvent("download");
  await reopened.getByRole("link", { name: "Download" }).click();
  expect((await download).suggestedFilename()).toBe("research-brief.md");
  await reopened.getByRole("button", { name: "Close detail" }).click();
  await go(reopened, "Analytics");
  await expect(reopened.getByRole("table", { name: "Usage records" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("pending approvals can be inspected and decided on later pages", async ({ context, page, platform }) => {
  const post = (path: string, data: object) => context.request.post(platform.url + "/api/v2" + path, {
    headers: { authorization: "Bearer " + platform.token, "x-chh-action": "1" }, data
  });
  expect((await post("/teams/research", {})).ok()).toBe(true);
  const conversation = await post("/conversations", { title: "Approval queue" });
  expect(conversation.ok()).toBe(true);
  const { id } = await conversation.json();
  for (let number = 1; number <= 51; number++) {
    const result = await post("/conversations/" + id + "/messages", {
      text: "Research objective " + number, requestId: "approval-" + number, requireApproval: true
    });
    expect(result.ok()).toBe(true);
  }

  await signIn(page, platform.url, platform.token);
  await go(page, "Approvals");
  await expect(page.getByText("Research objective 1", { exact: true })).toBeVisible();
  await expect(page.getByText("Page 1 of 2", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByText("Page 2 of 2", { exact: true })).toBeVisible();
  await expect(page.getByText("Research objective 51", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Inspect request" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Research objective 51", { exact: true }).first()).toBeVisible();
  await dialog.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(dialog.getByText("Rejected", { exact: true }).first()).toBeVisible();
  await dialog.getByRole("button", { name: "Close detail" }).click();
  await expect(page.getByText("Research objective 1", { exact: true })).toBeVisible();
});

test("budget blocks admission, workspace stop disables dispatch, PWA caches only its offline shell", async ({ context, page, platform }) => {
  await signIn(page, platform.url, platform.token);
  await page.getByRole("button", { name: "Install research team" }).click();
  await expect(page.getByRole("button", { name: /Planning agent/ })).toBeVisible();
  await go(page, "Settings");
  await page.getByLabel("New limit (USD)").fill("0");
  await page.getByRole("button", { name: "Save limit" }).click();
  await expect(page.getByText("Workspace budget saved.")).toBeVisible();
  await openConversation(page, "Review workflow admission under a zero budget");
  await expect.poll(async () => (await authenticated(context, platform.url)).tasks.some((task: { status: string; reason?: string }) =>
    task.status === "blocked" && /budget/i.test(task.reason ?? "")
  )).toBe(true);
  await expect.poll(async () => (await authenticated(context, platform.url)).attempts.length).toBe(0);
  await go(page, "Mission Control");
  await page.getByRole("button", { name: "Emergency stop" }).click();
  await page.getByRole("button", { name: "Stop workspace" }).click();
  await expect(page.getByText("Stopped", { exact: true }).first()).toBeVisible();
  await go(page, "Conversations");
  await expect(page.getByRole("button", { name: "Send objective" })).toBeDisabled();
  await go(page, "Mission Control");
  await page.getByRole("button", { name: "Resume" }).click();
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();

  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  const cache = await page.evaluate(async () => {
    const names = await caches.keys();
    const requests = await Promise.all(names.map(async (name) => (await (await caches.open(name)).keys()).map((entry) => new URL(entry.url).pathname)));
    return requests.flat();
  });
  expect(cache).toContain("/");
  expect(cache).toContain("/manifest.webmanifest");
  expect(cache.some((path) => path.startsWith("/api/"))).toBe(false);
  const stored = await page.evaluate(() => JSON.stringify(localStorage));
  expect(stored).not.toContain(platform.token);
  expect(stored).not.toContain("zero budget");
  await context.setOffline(true);
  await expect(page.getByText("Showing stale workspace data.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Emergency stop" })).toBeDisabled();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Command Center", exact: true })).toBeVisible();
  await expect(page.getByText("Offline", { exact: true })).toBeVisible();
  await context.setOffline(false);
  await expect(page.getByRole("heading", { name: "Mission Control", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await expect.poll(async () => (await authenticated(context, platform.url)).objectives.length).toBe(1);
});
