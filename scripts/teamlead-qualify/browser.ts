import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { chromium, type Browser, type Page } from "playwright-core";

import { QualifyError } from "./process.ts";

const describe = (cause: unknown) =>
  cause instanceof Error ? cause.message.split("\n").slice(0, 4).join(" ") : String(cause);

/** Launches playwright-core's bundled Chromium in the caller's scope. */
export const launchBrowser = Effect.fn("qualify.launchBrowser")(function* (input: {
  readonly headed: boolean;
  readonly shots: string;
}) {
  const path = yield* Path.Path;
  const browser = yield* Effect.acquireRelease(
    Effect.tryPromise({
      // Playwright's own handlers exit the process on Ctrl-C, skipping the server teardown; the
      // scope's release closes the browser instead.
      try: () =>
        chromium.launch({ headless: !input.headed, handleSIGINT: false, handleSIGTERM: false }),
      catch: (cause) =>
        new QualifyError({
          message: `Could not launch Chromium (run \`npx playwright-core install chromium-headless-shell\` from scripts/ if it is missing): ${describe(cause)}`,
        }),
    }),
    (launched: Browser) => Effect.promise(() => launched.close()).pipe(Effect.ignore),
  );
  const page = yield* Effect.tryPromise({
    try: async () => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      return context.newPage();
    },
    catch: (cause) => new QualifyError({ message: `Could not open a page: ${describe(cause)}` }),
  });
  let count = 0;
  const shot = (name: string) =>
    Effect.tryPromise({
      try: async () => {
        count += 1;
        const file = path.join(input.shots, `${String(count).padStart(2, "0")}-${name}.png`);
        await page.screenshot({ path: file });
        return file;
      },
      catch: (cause) => new QualifyError({ message: `screenshot ${name}: ${describe(cause)}` }),
    });
  return makeUi(page, shot);
});

/** One UI step: a failure keeps a screenshot of where it stopped. */
function step<A>(
  page: Page,
  shot: (name: string) => Effect.Effect<string, QualifyError>,
  name: string,
  action: () => Promise<A>,
) {
  return Effect.tryPromise({
    try: action,
    catch: (cause) => new QualifyError({ message: `${name}: ${describe(cause)}` }),
  }).pipe(
    Effect.tapError(() =>
      shot(`failed-${name.replaceAll(/[^a-z0-9]+/gi, "-")}`).pipe(Effect.ignore),
    ),
  );
}

const panelOf = (page: Page) => page.getByRole("region", { name: "TeamLead", exact: true });
const attrValue = (value: string) => value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');

/** Prompt text without inline markdown marks, as a card's rendered label reads. */
const plainText = (text: string) =>
  text
    .replaceAll(/[`*_~]/g, "")
    .replaceAll(/\s+/g, " ")
    .trim();

function makeUi(page: Page, shot: (name: string) => Effect.Effect<string, QualifyError>) {
  const run = <A>(name: string, action: () => Promise<A>) => step(page, shot, name, action);

  const openLead = (leadUrl: string) =>
    run("open lead thread", async () => {
      if (page.url() !== leadUrl) await page.goto(leadUrl);
      const panel = panelOf(page);
      const open = page.getByRole("button", { name: "Open TeamLead", exact: true });
      await panel.or(open).first().waitFor({ timeout: 60_000 });
      if (!(await panel.isVisible())) await open.click();
      await panel.waitFor({ timeout: 30_000 });
    });

  return {
    shot,
    url: () => page.url(),

    pair: (pairUrl: string) =>
      run("pair browser", async () => {
        await page.goto(pairUrl);
        await page.waitForURL((url) => !url.pathname.startsWith("/pair"), { timeout: 60_000 });
      }),

    /** Opens a TeamLead draft and returns the composer's model label. */
    openTeamleadDraft: (webOrigin: string) =>
      run("open TeamLead draft", async () => {
        await page.goto(`${webOrigin}/`);
        await page.getByRole("button", { name: "New TeamLead", exact: true }).click();
        await page.getByText("Sends as a TeamLead lead").waitFor({ timeout: 30_000 });
        await page
          .getByRole("button", { name: "Start voice input", exact: true })
          .waitFor({ timeout: 30_000 });
        // The model picker sits right before the voice button in the composer.
        const labels = await page
          .locator("main")
          .getByRole("button")
          .evaluateAll((buttons) =>
            buttons.map((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim()),
          );
        return labels[labels.indexOf("Start voice input") - 1] ?? "(model button not found)";
      }),

    /** Sends the lead request and returns the lead thread's URL once the draft becomes a thread. */
    sendLeadRequest: (text: string) =>
      run("send lead request", async () => {
        await page.locator("main [contenteditable=true]").first().click();
        await page.keyboard.insertText(text);
        await page.getByRole("button", { name: "Submit message", exact: true }).click();
        await page.waitForURL(
          (url) => !url.pathname.startsWith("/draft/") && url.pathname.split("/").length === 3,
          { timeout: 120_000 },
        );
        return page.url();
      }),

    openLead,

    waitForApproveButton: (leadUrl: string, timeoutMs: number) =>
      Effect.andThen(
        openLead(leadUrl),
        run("wait for the plan", () =>
          panelOf(page)
            .getByRole("button", { name: "Approve and start", exact: true })
            .waitFor({ timeout: timeoutMs }),
        ),
      ),

    approve: () =>
      run("approve and start", async () => {
        const button = panelOf(page).getByRole("button", {
          name: "Approve and start",
          exact: true,
        });
        await button.scrollIntoViewIfNeeded();
        await button.click();
        await button.waitFor({ state: "detached", timeout: 60_000 });
      }),

    /** Reserves a question for the person under Needs you; false when the panel offers no reserve. */
    reserveQuestion: (leadUrl: string, requestId: string) =>
      Effect.andThen(
        openLead(leadUrl),
        run("reserve question", async () => {
          const item = panelOf(page).locator("li", {
            has: page.locator(`button[data-request-id="${attrValue(requestId)}"]`),
          });
          const reserve = item.getByRole("button", { name: "Reserve for me", exact: true });
          try {
            await reserve.waitFor({ timeout: 20_000 });
          } catch {
            return false;
          }
          await reserve.click();
          await item
            .getByRole("button", { name: "Release to lead", exact: true })
            .waitFor({ timeout: 20_000 });
          return true;
        }),
      ),

    /** Picks an option of the open question card in a worker thread. */
    /**
     * Selects the option and returns once the card is gone. A single-choice card submits 200ms
     * after the click, and leaving the page first cancels that, so the step stays until the
     * card closes and presses Submit itself if it does not.
     */
    answerQuestion: (input: {
      readonly threadUrl: string;
      readonly prompt: string | undefined;
      readonly options: ReadonlyArray<string>;
      readonly option: string;
    }) =>
      run("answer question", async () => {
        await page.goto(input.threadUrl);
        // The card renders the prompt as markdown, so its accessible name can differ from the
        // recorded text; the card is found by its options and confirmed by its prompt.
        let groups = page.getByRole("group");
        for (const label of new Set([...input.options, input.option])) {
          groups = groups.filter({
            has: page.getByRole("button").filter({ has: page.getByText(label, { exact: true }) }),
          });
        }
        await groups.first().waitFor({ timeout: 60_000 });
        const names = await groups.evaluateAll((elements) =>
          elements.map((element) => {
            const id = element.getAttribute("aria-labelledby");
            const label = id ? element.ownerDocument.getElementById(id) : null;
            return label?.textContent ?? "";
          }),
        );
        const wanted = input.prompt === undefined ? undefined : plainText(input.prompt);
        const named = names.findIndex((name) => plainText(name) === wanted);
        if (named < 0 && names.length !== 1) {
          throw new Error(
            `${names.length} question cards offer these options and none reads "${input.prompt ?? ""}"`,
          );
        }
        const group = groups.nth(Math.max(named, 0));
        const matched =
          named >= 0
            ? "matched the card by its options and prompt"
            : "matched the only card with these options";
        await group
          .getByRole("button")
          .filter({ has: page.getByText(input.option, { exact: true }) })
          .first()
          .click();
        const closed = await group.waitFor({ state: "detached", timeout: 5_000 }).then(
          () => true,
          () => false,
        );
        if (closed) return `${matched}; selected the option; the card submitted it`;
        const submit = page
          .locator("main")
          .getByRole("button", { name: /^Submit(?: answers?)?$/ })
          .first();
        await submit.click({ timeout: 10_000 });
        await group.waitFor({ state: "detached", timeout: 30_000 });
        return `${matched}; selected the option and pressed Submit`;
      }),

    stopWorker: (threadUrl: string) =>
      run("stop worker", async () => {
        await page.goto(threadUrl);
        const stop = page.getByRole("button", { name: "Stop generation", exact: true });
        await stop.waitFor({ timeout: 60_000 });
        await stop.click();
      }),

    /** Finds "<title> · Interrupted" under Needs you, then chooses Retry in that task's row. */
    retryInterrupted: (leadUrl: string, title: string, timeoutMs: number) =>
      Effect.andThen(
        openLead(leadUrl),
        Effect.gen(function* () {
          const item = panelOf(page).getByRole("button", {
            name: `${title} · Interrupted`,
            exact: true,
          });
          yield* run("find Interrupted under Needs you", () =>
            item.waitFor({ timeout: timeoutMs }),
          );
          const needsYou = yield* shot("needs-you-interrupted");
          const target = yield* run("open interrupted task", async () => {
            const id = await item.getAttribute("aria-controls");
            await item.click();
            return id;
          });
          if (target === null) {
            return yield* new QualifyError({ message: "The Interrupted item names no task row." });
          }
          yield* run("choose Retry", async () => {
            const retry = page
              .locator(`[id="${attrValue(target)}"]`)
              .getByRole("button", { name: "Retry", exact: true });
            await retry.waitFor({ timeout: 30_000 });
            await retry.click();
          });
          return needsYou;
        }),
      ),
  };
}
export type Ui = Effect.Success<ReturnType<typeof launchBrowser>>;
