import { assert, describe, it } from "@effect/vitest";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Server Restart Continuation & Recovery", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "restart-continuation-off",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "cancels an interrupted turn on startup and automatically continues it when enabled",
    () => {
      const t1 = Thread.ref("restart-auto");
      return autoContinueStory(
        Story.runningTurn(t1, "refactor parser"),

        // Server restarts while turn is running -> old run is cancelled, continuation turn starts.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.runs(t1, ["cancelled", "completed"]),
      );
    },
  );

  // Codex reports a turn's start in whole seconds, so a turn accepted in the second its run started
  // reports a time before the run's millisecond start.
  it.effect.each(
    (["an ordinary thread", "a lead"] as const).flatMap((thread) =>
      (["person", "MCP"] as const).flatMap((sender) =>
        (["crash", "graceful shutdown"] as const).flatMap((stop) =>
          (["same", "next"] as const).map((second) => [thread, sender, stop, second] as const),
        ),
      ),
    ),
  )(
    "continues %s's cut %s message once after a %s when Codex reports the %s second",
    ([thread, sender, stop, second]) => {
      const t1 = Thread.ref(
        `restart-codex-${thread === "a lead" ? "lead" : "ordinary"}-${sender}-${stop}-${second}`,
      );
      return autoContinueStory(
        Story.advance("588 millis"),
        Story.when(
          thread === "a lead" ? Thread.create(t1, { teamleadRole: "lead" }) : Thread.create(t1),
        ),
        Story.when(
          Thread.send(
            t1,
            "refactor parser",
            sender === "MCP" ? { createdBy: "agent", creationSource: "mcp" } : {},
          ),
        ),
        Story.call(Provider.startTurn, { threadId: t1, text: /refactor parser$/ }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.codexTurnRunning(t1, second)),
        stop === "crash" ? [] : Story.shutdown(),
        Story.reconcile("startup"),
        Story.turnStarts(t1, /^Continue where you left off\./),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["cancelled", "completed"]),
      );
    },
  );

  it.effect(
    "keeps a lead's role through a rename and a restart, but not on its child or fork",
    () => {
      const lead = Thread.ref("restart-lead");
      const worker = Thread.ref("restart-lead-worker");
      const fork = Thread.ref("restart-lead-fork");
      return noContinueStory(
        Story.when(Thread.create(lead, { teamleadRole: "lead" })),
        Story.when(Thread.send(lead, "split the work")),
        Story.turnStarts(lead, "split the work"),
        Story.when(Thread.delegate(lead, "worker task", { as: worker })),
        Story.turnStarts(worker, /worker task/),
        Story.emit(Provider.turnCompleted(lead)),
        Story.when(Thread.fork(lead, fork)),
        Story.when(Thread.updateMetadata(lead, { title: "Renamed lead" })),

        // The restart cuts the worker, whose result wakes the lead.
        Story.reconcile("startup"),
        Story.call(Provider.startTurn, { threadId: lead }),
        Story.succeed(Provider.startTurn),
        Story.runs(worker, ["cancelled"]),
        Story.projection(lead, (p) => {
          assert.equal(p.thread.title, "Renamed lead");
          assert.equal(p.thread.teamleadRole, "lead");
          assert.lengthOf(p.subagents, 1);
          assert.equal(p.subagents[0]?.status, "cancelled");
        }),
        Story.shell(lead, (shell) => assert.equal(shell.teamleadRole, "lead")),
        Story.projection(worker, (p) => assert.notProperty(p.thread, "teamleadRole")),
        Story.projection(fork, (p) => assert.notProperty(p.thread, "teamleadRole")),
      );
    },
  );

  it.effect("cancels an interrupted turn without continuing when continuation is disabled", () => {
    const t1 = Thread.ref("restart-disabled");
    return noContinueStory(
      Story.runningTurn(t1, "refactor parser"),

      // Server restarts with continuation disabled -> cancelled, no new startTurn.
      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled"]),
    );
  });

  it.effect(
    "upgrades a cut blocking delegate_task to completionWake=always so it wakes its parent",
    () => {
      const parent = Thread.ref("cut-blocking-parent");
      const waited = Thread.ref("cut-blocking-waited");
      const asyncTask = Thread.ref("cut-blocking-async");
      return autoContinueStory(
        Story.runningTurn(parent, "coordinate tasks"),
        // Silence TestClock's false alarm under load. The step watchdog still catches hangs.
        Story.advance(0),
        Story.when(
          Thread.delegate(parent, "blocking child", {
            as: waited,
            completionWake: "settled_only",
          }),
        ),
        Story.turnStarts(waited, /blocking child/),

        Story.when(
          Thread.delegate(parent, "async child", {
            as: asyncTask,
            completionWake: "always",
          }),
        ),
        Story.turnStarts(asyncTask, /async child/),

        // Restart cuts parent and both children; blocking child is upgraded to wake its parent.
        Story.reconcile("startup"),
        Story.projection(parent, (p) => {
          const waitedTask = p.subagents.find((task) => task.prompt === "blocking child");
          const asyncSub = p.subagents.find((task) => task.prompt === "async child");
          assert.equal(waitedTask?.completionWake, "always");
          assert.equal(asyncSub?.completionWake, "always");
        }),

        // Answer continuations spawned by startup recovery.
        Story.call(Provider.startTurn, { threadId: parent }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: waited }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: asyncTask }),
        Story.succeed(Provider.startTurn),
      );
    },
  );

  it.effect(
    "continues a cut run ahead of queued follow-ups, leaving queued follow-ups held",
    () => {
      const t1 = Thread.ref("restart-queued");
      return autoContinueStory(
        Story.runningTurn(t1, "first task"),
        Story.when(Thread.queue(t1, "queued follow-up")),
        Story.runs(t1, ["running", "queued"]),

        // Restart cancels run 1 and runs continuation FIRST while keeping the queued follow-up held.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.projection(t1, (p) => {
          const queued = p.runs.find((r) => r.status === "queued");
          assert.isDefined(queued);
          assert.isTrue(queued.queueHeld);
        }),
      );
    },
  );

  it.effect("does not continue a run the user already asked to stop before the restart", () => {
    const t1 = Thread.ref("restart-after-stop");
    return autoContinueStory(
      Story.runningTurn(t1, "stop me before restart"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Process dies while interruptTurn is in flight; startup recovery must NOT resume the stopped run.
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.projection(t1, (p) => {
        assert.equal(p.runs.length, 1);
        assert.notEqual(p.runs[0]?.status, "running");
      }),
    );
  });

  it.effect(
    "stops auto-continuing after 3 consecutive process losses even across 22+ minutes",
    () => {
      const t1 = Thread.ref("restart-process-loss-cap");
      return autoContinueStory(
        Story.runningTurn(t1, "long running job"),

        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // The 4th process loss exceeds the continuation cap even outside the 5m loop window.
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "cancelled", "cancelled"]),
      );
    },
  );
});

describe("Spec: Provider Runtime Recovery", () => {
  const story = Story.make({
    name: "runtime-recovery",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "cancels in-flight runs, expires live runtime requests, and stops persisted sessions idempotently on process loss",
    () => {
      const t1 = Thread.ref("recovery-live-request");
      let eventsAfterFirstReconcile = 0;
      return story(
        Story.runningTurn(t1, "run migration"),
        Story.emit(Provider.approvalRequest(t1, { id: "approval-lost" })),
        Story.emit(Provider.userInputRequest(t1, { id: "question-lost" })),

        Story.reconcile("startup"),
        Story.events(t1, (events) => {
          eventsAfterFirstReconcile = events.length;
        }),
        Story.reconcile("startup"),
        Story.events(t1, (events) => {
          assert.equal(events.length, eventsAfterFirstReconcile);
        }),
        Story.runs(t1, ["cancelled"]),
        Story.projection(t1, (p) => {
          const byId = new Map<string, (typeof p.runtimeRequests)[number]>(
            p.runtimeRequests.map((req) => [req.id, req]),
          );
          assert.equal(byId.get("approval-lost")?.status, "expired");
          assert.equal(byId.get("approval-lost")?.responseCapability.type, "not_resumable");
          assert.equal(byId.get("question-lost")?.status, "expired");
          assert.equal(byId.get("question-lost")?.responseCapability.type, "not_resumable");
          assert.isTrue(p.providerSessions.every((session) => session.status === "stopped"));
        }),
      );
    },
  );

  it.effect("preserves async message-backed questions across startup and shutdown recovery", () => {
    const t1 = Thread.ref("recovery-async-question");
    return story(
      Story.runningTurn(t1, "ask async question"),
      Story.emit(Provider.userInputRequest(t1, { id: "async-q-1", responseMode: "message" })),
      Story.emit(Provider.turnCompleted(t1)),

      // Both shutdown and startup recovery keep async message-backed questions pending.
      Story.reconcile("shutdown"),
      Story.advance("1 second"),
      Story.reconcile("startup"),
      Story.projection(t1, (p) => {
        const question = p.runtimeRequests.find((req) => req.id === "async-q-1");
        assert.isDefined(question);
        assert.equal(question.status, "pending");
        assert.equal(question.responseCapability.type, "message");
      }),
    );
  });

  it.effect(
    "terminalizes stale running background commands on settled runs during recovery",
    () => {
      const t1 = Thread.ref("recovery-stale-bg");
      return story(
        Story.runningTurn(t1, "start background watcher"),
        Story.emit(
          Provider.commandItem(t1, {
            id: "bg-cmd-stale",
            command: "npm run watch",
            status: "running",
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),

        Story.reconcile("startup"),
        Story.projection(t1, (p) => {
          const cmd = p.turnItems.find((item) => item.id === "bg-cmd-stale");
          assert.isDefined(cmd);
          assert.notEqual(cmd.status, "running");
        }),
      );
    },
  );

  it.effect(
    "leaves delegated tasks on a settled parent to their own child threads after process loss",
    () => {
      const parent = Thread.ref("recovery-deleg-parent");
      const child = Thread.ref("recovery-deleg-child");
      return story(
        Story.runningTurn(parent, "spawn worker"),
        // Silence TestClock's false alarm under load. The step watchdog still catches hangs.
        Story.advance(0),
        Story.when(Thread.delegate(parent, "child job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child job/),
        Story.emit(Provider.turnCompleted(parent)),

        // Startup recovery cancels the child's run, which settles the child and wakes the parent.
        Story.reconcile("startup"),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(child, ["cancelled"]),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.status, "completed");
          assert.notEqual(p.subagents[0]?.status, "running");
        }),
      );
    },
  );

  it.effect("holds queued messages across process loss until explicitly resumed", () => {
    const t1 = Thread.ref("recovery-queued-hold");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "queued-after-crash")),

      Story.reconcile("startup"),
      Story.runs(t1, ["cancelled", "queued:held"]),

      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, "queued-after-crash"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["cancelled", "completed"]),
    );
  });

  it.effect("settles a native subagent's child thread when its provider process is gone", () => {
    const parent = Thread.ref("recovery-native-subagent-parent");
    const child = Thread.ref("recovery-native-subagent-child");
    return story(
      Story.runningTurn(parent, "audit adapters in background"),
      Story.emit(
        Provider.nativeChild(parent, {
          child,
          status: "running",
        }),
      ),
      Story.emit(Provider.turnCompleted(parent, { childTurnsContinue: true })),

      Story.reconcile("startup"),
      Story.projection(parent, (p) => {
        const subagent = p.subagents[0];
        assert.isDefined(subagent);
        assert.notEqual(subagent.status, "running");
      }),
      Story.projection(child, (p) => {
        assert.isTrue(p.nodes.every((node) => node.status !== "running"));
        assert.isTrue(p.turnItems.every((item) => item.status !== "running"));
      }),
    );
  });
});

describe("Regressions: Restart Continuation", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-regressions",
    continueThreadsAfterServerUpdate: true,
  });

  it.effect(
    "[PR #27222] chains continuation across repeated restarts and never duplicates or cancels a completed run",
    () => {
      const t1 = Thread.ref("chained-restart-cont");
      return autoContinueStory(
        Story.runningTurn(t1, "long analysis"),

        // First restart -> continuation #1 starts and is running when a second restart hits.
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // Second restart -> server chains continuation #2 cleanly and completes.
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        // Shutdown/startup after completion never cancels or duplicates the completed run.
        Story.advance("1 second"),
        Story.reconcile("shutdown"),
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "completed"]),
      );
    },
  );
  // TeamLead threads order restart work against a person's message; ordinary threads keep this order.
  it.effect.each(
    (["crash", "graceful shutdown"] as const).flatMap((stop) =>
      (["person", "MCP"] as const).map((sender) => [stop, sender] as const),
    ),
  )(
    "continues an ordinary thread's cut turn after a %s with a %s message queued",
    ([stop, sender]) => {
      const t1 = Thread.ref(
        `restart-ordinary-queued-${stop === "crash" ? "crash" : "graceful"}-${sender}`,
      );
      return autoContinueStory(
        Story.runningTurn(t1, "first"),
        Story.when(
          Thread.queue(
            t1,
            "second",
            sender === "MCP" ? { createdBy: "agent", creationSource: "mcp" } : {},
          ),
        ),
        stop === "crash" ? [] : Story.shutdown(),
        Story.reconcile("startup"),
        Story.turnStarts(t1, /^Continue where you left off\./),
        Story.emit(Provider.turnCompleted(t1)),
        ...(sender === "MCP"
          ? [
              ...Story.turnStarts(t1, /second$/),
              Story.emit(Provider.turnCompleted(t1)),
              Story.runs(t1, ["cancelled", "completed", "completed"]),
            ]
          : [Story.runs(t1, ["cancelled", "queued:held", "completed"])]),
      );
    },
  );

  it.effect.each(["crash", "graceful shutdown"] as const)(
    "returns an ordinary thread's unaccepted start to its held queue after a %s",
    (stop) => {
      const t1 = Thread.ref(
        `restart-ordinary-unaccepted-${stop === "crash" ? "crash" : "graceful"}`,
      );
      return autoContinueStory(
        Story.when(Thread.create(t1)),
        Story.when(Thread.send(t1, "first")),
        Story.call(Provider.startTurn, { threadId: t1, text: "first" }),
        Story.when(Thread.queue(t1, "second")),
        stop === "crash" ? [] : Story.shutdown(),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        Story.runs(t1, ["queued:held", "queued:held"]),
        Story.when(Thread.resumeQueue(t1)),
        Story.turnStarts(t1, "first"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "second"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
      );
    },
  );
});
