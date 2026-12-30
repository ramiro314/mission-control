import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

/**
 * A single-choice question opens on the agent's recommendation, and an answer of your own
 * words alone can still be sent (fork:decision-forms).
 *
 * The form opens with the recommended radio checked, so its text box starts as context for
 * that pick, which a plan-decisions form sends as the note. "Clear choice" keeps the text and
 * makes it the answer on its own, sent as Other with nothing selected. A Foreman draft in its
 * own words opens the same way, with no pick, and revert restores the recommendation.
 *
 * The review is asked through `POST /mcp/reviews`, the route the MCP tool uses, from a
 * dispatched session whose agent is faked - no model call is made.
 */

const TASK = "choose how the installer runs";
const EVIDENCE = artifactsDir("decision-other-choice");
const QUESTION = "How should the installer run?";
const RECOMMENDED = "Run install.sh inside WSL";
const LISTED = "PowerShell script";

const DECISIONS = [
  {
    id: "install",
    question: QUESTION,
    allowOther: true,
    options: [
      { id: "wsl", label: RECOMMENDED, recommended: true },
      { id: "ps", label: LISTED },
    ],
  },
];

async function shoot(page: Page, name: string, target: Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  // eslint-disable-next-line no-console
  console.log(`CAPTURED e2e/.artifacts/decision-other-choice/${name}.png`);
}

async function dispatch(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(TASK);
  await dialog
    .locator("select")
    .filter({ hasText: "finish without a Workflow" })
    .selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row")).toHaveCount(1);
}

function token(daemon: DaemonHandle): string {
  return readFileSync(join(daemon.home, "token"), "utf8").trim();
}

/** The dispatched session once it has bound its agent id (a Foreman note is keyed by it). */
async function boundSession(daemon: DaemonHandle): Promise<{ id: string; cwd: string }> {
  let found: { id: string; cwd: string } | null = null;
  await expect
    .poll(async () => {
      const all = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Array<{
        id: string;
        cwd: string | null;
        runtime: string;
        agentSessionId: string | null;
        foremanInvite: string | null;
      }>;
      const sdk = all.find((s) => s.runtime === "sdk");
      found = sdk?.cwd && sdk.agentSessionId && sdk.foremanInvite ? { id: sdk.id, cwd: sdk.cwd } : null;
      return found;
    })
    .toBeTruthy();
  return found!;
}

async function ask(daemon: DaemonHandle, cwd: string): Promise<string> {
  const res = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({
      env: {},
      cwd,
      kind: "plan-decisions",
      title: "Installer plan",
      body: "Pick how the installer runs on Windows.",
      decisions: DECISIONS,
    }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

async function answerFor(
  daemon: DaemonHandle,
  id: string,
): Promise<{ status: string; response: string | null; selections: unknown }> {
  const res = await fetch(`${daemon.baseURL}/mcp/reviews/${id}/wait`, {
    headers: { "x-harness-token": token(daemon) },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { status: string; response: string | null; selections: unknown };
}

async function setup(dashboard: Page, daemon: DaemonHandle): Promise<{ sessionId: string; reviewId: string }> {
  await dispatch(dashboard, daemon);
  const live = await boundSession(daemon);
  return { sessionId: live.id, reviewId: await ask(daemon, live.cwd) };
}

async function openReview(dashboard: Page): Promise<Locator> {
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  await dashboard.locator(".console-detail").getByRole("button", { name: /to review/ }).click();
  const modal = dashboard.locator(".review-modal");
  await expect(modal).toBeVisible();
  return modal;
}

function controls(modal: Locator): { recommended: Locator; context: Locator; answer: Locator; clear: Locator } {
  return {
    recommended: modal.getByRole("radio", { name: new RegExp(RECOMMENDED) }),
    context: modal.getByRole("textbox", { name: `Optional context: ${QUESTION}` }),
    answer: modal.getByRole("textbox", { name: `Your answer: ${QUESTION}` }),
    clear: modal.getByRole("button", { name: `Clear choice for ${QUESTION}` }),
  };
}

test("text beside the preselected pick is context, and Clear choice sends it alone", async ({
  dashboard,
  daemon,
}) => {
  const { reviewId } = await setup(dashboard, daemon);
  const modal = await openReview(dashboard);
  const { recommended, context, answer, clear } = controls(modal);

  await expect(recommended).toBeChecked();
  await context.fill("Use a VM");
  await expect(modal.getByText(`Selected: ${RECOMMENDED}, Note: Use a VM`, { exact: true })).toBeVisible();

  await clear.click();
  await expect(recommended).not.toBeChecked();
  await expect(answer).toHaveValue("Use a VM");
  await expect(modal.getByText("Selected: Other: Use a VM", { exact: true })).toBeVisible();
  await shoot(dashboard, "other-only-answer", modal);
  await modal.getByRole("button", { name: "Submit" }).click();
  await expect(modal).toBeHidden();

  const review = await answerFor(daemon, reviewId);
  expect(review.selections).toEqual([{ decisionId: "install", selected: [], other: "Use a VM" }]);
  expect(review.response).toBe(`Plan decisions submitted:\n\n• ${QUESTION}\n  Other: Use a VM`);
});

test("a Foreman draft in its own words opens with no pick, and revert restores the recommendation", async ({
  dashboard,
  daemon,
}) => {
  const { sessionId, reviewId } = await setup(dashboard, daemon);
  const res = await fetch(`${daemon.baseURL}/api/sessions/${encodeURIComponent(sessionId)}/note`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      purpose: "Choosing how the installer runs.",
      recommendation: "Run it in a VM instead.",
      disposition: "pending",
      lastAction: "drafted answers on the decision form (awaiting you)",
      handledMarker: `review:${reviewId}`,
      draft: [{ decisionId: "install", selected: [], other: "Use a VM" }],
    }),
  });
  expect(res.status).toBe(200);

  const modal = await openReview(dashboard);
  const { recommended, context, answer } = controls(modal);
  const banner = modal.getByRole("status", { name: "Foreman's draft" });
  await expect(banner).toBeVisible();
  await expect(recommended).not.toBeChecked();
  await expect(answer).toHaveValue("Use a VM");
  await expect(modal.getByText("Selected: Other: Use a VM (Foreman's draft)")).toBeVisible();

  await banner.getByRole("button", { name: "Revert to recommendation" }).click();
  await expect(recommended).toBeChecked();
  await expect(context).toHaveValue("");
  await expect(modal.getByText(`Selected: ${RECOMMENDED}`, { exact: true })).toBeVisible();
});
