import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  T3_TEAMLEAD_INSTRUCTIONS,
  T3_TEAMLEAD_SECTIONS,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 Teamlead", () => {
  it("keeps the agreement in native history without appending another copy on follow-up", () => {
    const state = {
      teamleadRole: "lead",
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const prompt = "Delegate the approved task";
    const cursor = (orchestrationDelivered: boolean) =>
      t3OrchestrationPrompt({
        ...state,
        prompt,
        orchestrationDelivered,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
      });
    const acp = t3AcpPromptWithInstructions({ state, prompt });
    assert.include(acp, "ACP fallback");
    for (const text of [
      acp,
      cursor(false),
      t3OrchestrationSystemPrompt(true, false, false, "lead")!,
    ]) {
      assert.lengthOf(text.split(T3_TEAMLEAD_INSTRUCTIONS), 2);
      assert.include(text, "T3 tools may load late");
      assert.notInclude(text, "Fix small review findings yourself");
    }
    assert.equal(cursor(true), prompt);
    assert.equal(t3AcpPromptWithInstructions({ state, prompt, previousState: state }), prompt);
    assert.equal(t3AcpPromptWithInstructions({ state, prompt: "/compact" }), "/compact");
    const changed = t3AcpPromptWithInstructions({
      state: { ...state, interactionMode: "plan" },
      prompt,
      previousState: state,
    });
    assert.include(changed, "interaction mode: Plan");
    assert.notInclude(changed, T3_TEAMLEAD_INSTRUCTIONS);
    assert.notInclude(
      t3AcpPromptWithInstructions({ state, prompt, resumedWithInstructions: true }),
      T3_TEAMLEAD_INSTRUCTIONS,
    );
    assert.equal(
      t3OrchestrationSystemPrompt(false, false, false, "lead"),
      T3_TEAMLEAD_INSTRUCTIONS,
    );
  });

  it("replaces the ordinary delegation rules only for the lead, even without native subagents", () => {
    for (const native of [true, false]) {
      const ordinary = t3CodeOrchestrationSections(native).join("\n");
      const lead = t3CodeOrchestrationSections(native, { teamleadRole: "lead" }).join("\n");
      assert.include(lead, "## T3 Teamlead");
      assert.notInclude(lead, "verdict approved or");
      assert.include(lead, "reviewer");
      assert.include(lead, "autoAccept");
      assert.include(lead, "Never approve");
      assert.include(lead, "Assign reviewer");
      const options = { themeRouting: true, widgetRouting: true };
      const sections = t3CodeOrchestrationSections(native, { ...options, teamleadRole: "lead" });
      for (const section of sections)
        assert.isBelow(new TextEncoder().encode(section).byteLength, 4000);
      assert.deepEqual(sections, [
        ...T3_TEAMLEAD_SECTIONS,
        ...t3CodeOrchestrationSections(native, options).slice(1),
      ]);
      assert.include(sections.join("\n"), "t3_widget_set");
      assert.include(sections.join("\n"), "t3_theme_read");
      assert.notInclude(ordinary, T3_TEAMLEAD_SECTIONS[0]);
      assert.notInclude(ordinary, "## T3 Teamlead");
      assert.notInclude(ordinary, "teamlead_chat_decision");
      for (const rule of ["Fix small review findings yourself", "As a subagent or child"]) {
        assert.include(ordinary, rule);
        assert.notInclude(lead, rule);
      }
      assert.equal(ordinary.includes("use your native tool"), native);
      assert.notInclude(lead, "use your native tool");
      for (const rule of [
        ".teamlead/memory/MEMORY.md",
        "Approve and start plan N?",
        "approveAndStart accepts clear approval",
        "A clear merge request suffices",
        "On each accepted milestone",
        "Other actions need exact confirmation",
        'role:"implementation"',
        "teamlead_propose",
        "teamlead_status",
        "teamlead_action",
        "teamlead_check_landing",
        "Stop on failure",
        "Approval covers only local work within its limits",
        "revise",
        "reviewIndependence",
        "correctionCycles",
        "limits",
        "If halted",
        "Resume the team first.",
        "Release worker control first.",
        "control is user",
        "Only the user can cancel or interrupt a supervised worker",
        "Retain all workers",
        "changes-requested",
        "Approve and start",
        "teamlead_chat_decision",
        "actual messageId",
        "Only after receipt quote",
        "actual grant and scope",
        "Refuse remote targets",
        "If unsure, ask here.",
        "baseSha",
        "t3_pending_request",
        "permission prompts",
        "P1",
        "P2",
        "P3",
        "Never cite a wake",
        "diff",
        "SHA",
        "closing",
      ])
        assert.include(lead, rule);
    }
  });
});

describe("T3 device instructions", () => {
  it.each([
    ["device", "## T3 Code devices"],
    ["browser", "## T3 Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## T3 Code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## T3 Code browser",
      );
    }
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});
