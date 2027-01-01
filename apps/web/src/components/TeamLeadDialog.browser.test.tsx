import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AuthStandardClientScopes, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../test/render";
import { environmentPresentations } from "~/state/presentation";
import { projectEnvironment } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { threadEnvironment, environmentThreadShells } from "~/state/threads";
import { SidebarProvider } from "./ui/sidebar";
import { TeamLeadDialog } from "./TeamLeadDialog";

const project = {
  id: ProjectId.make("project"),
  environmentId: EnvironmentId.make("local"),
  title: "arcantus-web",
  workspaceRoot: "/workspace/render",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-03-17T19:12:28.000Z",
  updatedAt: "2026-03-17T19:12:28.000Z",
};
const initial = scopeProjectRef(project.environmentId, project.id);
const runPath = ".teamlead/runs/0101-website-easier-read-find-b5d9.json";
const plan = {
  version: 3,
  id: "0101-website-easier-read-find-b5d9",
  goal: "Make the website easier to read and find",
  lead: "lead-thread",
  updatedAt: "2027-01-01T07:38:45.005Z",
  phase: "draft",
  label: "Waiting for your approval",
  places: { "/workspace/app": { remote: "origin", base: "main", land: "ask" } },
  changes: [
    {
      id: "rss-feed",
      title: "Readers can subscribe to the blog with RSS",
      accept: ["rss-feed.txt exists"],
      state: "planned",
      label: "Planned",
    },
  ],
};
function filesFor(phase: string) {
  const run = { ...plan, phase, label: phase === "active" ? "Working" : plan.label };
  return {
    ".teamlead/runs/index.json": JSON.stringify([
      { id: run.id, goal: run.goal, lead: run.lead, phase },
    ]),
    [runPath]: JSON.stringify(run),
  };
}

function setup(files: Record<string, string>) {
  const stack = new DisposableStack();
  const lead = {
    id: ThreadId.make(plan.lead),
    projectId: project.id,
    environmentId: project.environmentId,
    runtimeMode: "full-access",
    interactionMode: "default",
    runtime: { status: "running" },
  };
  const connection = Atom.make(null);
  const thread = Atom.make(null);
  stack.use(vi.spyOn(environmentPresentations, "presentationAtom").mockReturnValue(connection));
  stack.use(vi.spyOn(environmentThreadShells, "quietThreadShellAtom").mockReturnValue(thread));
  const registry = AtomRegistry.make({
    initialValues: [
      [connection, { connection: { phase: "connected" }, serverConfig: {} }],
      [thread, lead],
    ],
  });
  stack.defer(() => registry.dispose());
  registry.mount(connection);
  registry.mount(thread);
  const session = Atom.make(
    AsyncResult.success<AuthSessionState>({
      authenticated: true,
      scopes: AuthStandardClientScopes,
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
    }),
  );
  stack.use(vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(session));
  stack.use(
    vi.spyOn(projectEnvironment, "readFile").mockImplementation(({ input: { relativePath } }) => {
      const contents = files[relativePath] ?? "";
      return Atom.make(
        AsyncResult.success({
          relativePath,
          contents,
          exists: relativePath in files,
          truncated: false,
          byteLength: contents.length,
        }),
      );
    }),
  );
  const turn = stack.use(
    vi.spyOn(threadEnvironment.startTurn, "run").mockReturnValue(Effect.succeed({ sequence: 1 })),
  );
  const dialog = (
    <RegistryContext value={registry}>
      <SidebarProvider>
        <TeamLeadDialog initial={initial} projects={[project]} close={vi.fn()} />
      </SidebarProvider>
    </RegistryContext>
  );
  return { dialog, turn, [Symbol.dispose]: () => stack.dispose() };
}

it("shows the revised plan before permitting a fresh approval", async () => {
  const files = filesFor("draft");
  using test = setup(files);
  const { turn } = test;
  await using _screen = await render(test.dialog);
  await expect.element(page.getByRole("heading", { name: plan.goal })).toBeVisible();
  await expect.element(page.getByText("rss-feed.txt exists")).toBeVisible();
  await expect
    .element(
      page.getByText("Opens a pull request into origin/main and waits for your OK to merge."),
    )
    .toBeVisible();
  const approve = page.getByRole("button", { name: "Approve plan" });
  files[runPath] = JSON.stringify({
    ...plan,
    updatedAt: "2027-01-01T07:40:00.000Z",
    changes: [{ ...plan.changes[0], title: "Include an Atom feed" }],
  });
  await approve.click();
  await expect.element(page.getByText("Include an Atom feed")).toBeVisible();
  await expect.element(page.getByText("The plan changed. Review it again.")).toBeVisible();
  expect(turn).not.toHaveBeenCalled();
  await approve.click();
  await expect.element(page.getByText("Sent to the lead.")).toBeVisible();
  expect(turn).toHaveBeenCalledTimes(1);
  expect(turn.mock.calls[0]?.[1].input).toMatchObject({
    threadId: plan.lead,
    runtimeMode: "full-access",
    interactionMode: "default",
    message: { text: `I approve the plan for ${plan.goal}.` },
  });
});

it("steers a busy lead, waits for the file to show a stop and keeps a failed message for retry", async () => {
  const files = filesFor("active");
  using test = setup(files);
  const { turn } = test;
  await using _screen = await render(test.dialog);
  const stop = page.getByRole("button", { name: "Stop" });
  await expect.element(stop).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Approve plan" })).not.toBeInTheDocument();
  await stop.click();
  await expect.element(page.getByText("Sent to the lead.")).toBeVisible();
  expect(turn.mock.calls[0]?.[1].input).toMatchObject({
    dispatchMode: "steer",
    message: {
      text: `Stop the TeamLead run ${plan.goal}. Start and land nothing more until I continue it.`,
    },
  });
  await expect.element(stop).toBeVisible();
  files[runPath] = "{";
  document.dispatchEvent(new Event("visibilitychange"));
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("The TeamLead file is damaged. This view is out of date.");
  await expect.element(stop).toBeDisabled();
  files[runPath] = JSON.stringify({
    ...plan,
    phase: "stopped",
    label: "Stopped",
    stopped: "lunch",
  });
  document.dispatchEvent(new Event("visibilitychange"));
  await page.getByRole("button", { name: "Continue" }).click();
  await expect.element(page.getByText("Sent to the lead.")).toBeVisible();
  expect(turn.mock.calls[1]?.[1].input.message.text).toBe(
    `Continue the TeamLead run ${plan.goal}.`,
  );
  const message = page.getByRole("textbox");
  await message.fill("Use 15%.");
  turn.mockReturnValueOnce(Effect.interrupt);
  const send = page.getByRole("button", { name: "Send" });
  await send.click();
  await expect.element(page.getByText("Could not send the message.")).toBeVisible();
  await expect.element(message).toHaveValue("Use 15%.");
  await send.click();
  await expect.element(message).toHaveValue("");
  expect(turn.mock.calls[3]?.[1].input).toMatchObject({
    threadId: plan.lead,
    dispatchMode: "steer",
    message: { text: "Use 15%." },
  });
});

it("remembers a decision across run and project switches and reopening until the file changes", async () => {
  const finished = {
    id: "0101-improve-app-bc67",
    goal: "Improve the app",
    phase: "done",
    label: "Finished",
  };
  const files = {
    ".teamlead/runs/index.json": JSON.stringify([plan, finished]),
    [runPath]: JSON.stringify(plan),
    [`.teamlead/runs/${finished.id}.json`]: JSON.stringify({ ...plan, ...finished }),
  };
  using test = setup(files);
  await using screen = await render(test.dialog);
  const approve = page.getByRole("button", { name: "Approve plan" });
  const confirmation = page.getByText("Sent to the lead.");
  await approve.click();
  await expect.element(confirmation).toBeVisible();
  await page.getByText("Switch run").click();
  await page.getByRole("option", { name: /Improve the app · Finished/ }).click();
  await expect.element(page.getByRole("heading", { name: finished.goal })).toBeVisible();
  await expect.element(confirmation).not.toBeInTheDocument();
  await page.getByText("Switch run").click();
  await page.getByRole("option", { name: /Make the website/ }).click();
  await expect.element(approve).toBeVisible();
  expect(approve.element()).toBeDisabled();
  await expect.element(confirmation).toBeVisible();
  await page.getByRole("button", { name: project.title }).click();
  await page.getByText(project.workspaceRoot).click();
  await expect.element(confirmation).toBeVisible();
  await expect.element(approve).toBeDisabled();
  await screen.unmount();
  await using _reopened = await render(test.dialog);
  await expect.element(confirmation).toBeVisible();
  await expect.element(approve).toBeDisabled();
  expect(test.turn).toHaveBeenCalledTimes(1);
  files[runPath] = JSON.stringify({ ...plan, updatedAt: "2027-01-01T07:40:00.000Z" });
  document.dispatchEvent(new Event("visibilitychange"));
  await expect.element(approve).toBeEnabled();
  await expect.element(confirmation).not.toBeInTheDocument();
});

it("checks revised landing targets before approving an active run and still allows stopping it", async () => {
  const files = filesFor("active");
  const proposal = {
    ...plan,
    phase: "active",
    asks: true,
    places: { ...plan.places, "/workspace/docs": { remote: null, base: "trunk", land: "local" } },
  };
  files[runPath] = JSON.stringify(proposal);
  using test = setup(files);
  await using _screen = await render(test.dialog);
  const approve = page.getByRole("button", { name: "Approve plan" });
  const stop = page.getByRole("button", { name: "Stop" });
  await expect.element(stop).toBeVisible();
  await expect.element(approve).toBeEnabled();
  await expect
    .element(page.getByText("docs · Merges into the local branch trunk. Nothing is pushed."))
    .toBeVisible();
  files[runPath] = JSON.stringify({
    ...proposal,
    updatedAt: "2027-01-01T07:40:00.000Z",
    places: { "/workspace/app": { remote: "upstream", base: "stable", land: "push" } },
  });
  await approve.click();
  await expect
    .element(page.getByText("Pushes to upstream/stable once everything passes."))
    .toBeVisible();
  expect(test.turn).not.toHaveBeenCalled();
  await approve.click();
  await expect.element(page.getByText("Sent to the lead.")).toBeVisible();
  expect(test.turn.mock.calls[0]?.[1].input.message.text).toBe(
    `I approve the plan for ${plan.goal}.`,
  );
  await expect.element(approve).toBeDisabled();
  await stop.click();
  await expect.element(stop).toBeDisabled();
  expect(test.turn.mock.calls[1]?.[1].input.message.text).toContain("Stop the TeamLead run");
});
