import { AsyncResult, AtomRegistry } from "effect/reactivity";
import type { ProjectReadFileResult } from "@t3tools/contracts";
import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const registryTasks = vi.hoisted(() => new Set<() => void>());

vi.mock("~/rpc/atomRegistry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return {
    appAtomRegistry: AtomRegistry.make({
      scheduleTask: (task) => {
        registryTasks.add(task);
        return () => {
          registryTasks.delete(task);
        };
      },
    }),
  };
});
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getOptimisticProjectFileQueryData,
  getProjectConfigQueryAtom,
  getProjectFileQueryAtom,
  optimisticFileAtom,
  resolveProjectFileQueryData,
  setProjectFileQueryData,
} from "./projectFilesQueryState";

const environmentId = EnvironmentId.make("environment-project-files-query-test");

function drainRegistryTasks(): void {
  while (registryTasks.size > 0) {
    const tasks = [...registryTasks];
    registryTasks.clear();
    for (const task of tasks) task();
  }
}

describe("project files queries", () => {
  afterEach(() => {
    clearProjectFileQueryData(environmentId, "/repo", "convex.json");
    drainRegistryTasks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("replaces the legacy config as soon as teamlead.json exists, even during an invalid edit", () => {
    const cwd = "/repo";
    const primary = {
      relativePath: "teamlead.json",
      exists: false,
      contents: "",
      byteLength: 0,
      truncated: false,
    };
    const legacy = {
      relativePath: "t3.json",
      contents: '{"defaultThreadEnvMode":"worktree"}',
      byteLength: 35,
      truncated: false,
    };
    const registry = AtomRegistry.make({
      initialValues: [
        [
          getProjectFileQueryAtom(environmentId, cwd, primary.relativePath),
          AsyncResult.success(primary),
          { skipInitialRun: true },
        ],
        [
          getProjectFileQueryAtom(environmentId, cwd, legacy.relativePath),
          AsyncResult.success(legacy),
          { skipInitialRun: true },
        ],
      ],
    });
    try {
      const config = getProjectConfigQueryAtom(environmentId, cwd);
      const read = () => AsyncResult.getOrElse(registry.get(config), () => null);
      expect(read()).toEqual(legacy);
      const edit = optimisticFileAtom(environmentId, cwd, primary.relativePath);
      const draft = { ...primary, exists: true, contents: "{", byteLength: 1 };
      registry.set(edit, { saved: false, data: draft });
      expect(read()).toEqual(draft);
      registry.set(edit, null);
      expect(read()).toEqual(legacy);
    } finally {
      registry.dispose();
    }
  });

  it("keeps the latest optimistic draft when an older write finishes", () => {
    vi.stubGlobal("window", {});
    const initial = {
      relativePath: "convex.json",
      contents: '{"nodeVersion":"20"}',
      byteLength: 20,
      truncated: false,
    } satisfies ProjectReadFileResult;
    setProjectFileQueryData(environmentId, "/repo", "convex.json", '{"nodeVersion":"220"}');
    setProjectFileQueryData(environmentId, "/repo", "convex.json", '{"nodeVersion":"22"}');

    expect(getOptimisticProjectFileQueryData(environmentId, "/repo", "convex.json")?.contents).toBe(
      '{"nodeVersion":"22"}',
    );

    expect(
      confirmProjectFileQueryData(environmentId, "/repo", "convex.json", '{"nodeVersion":"220"}'),
    ).toBe(false);

    expect(resolveProjectFileQueryData(environmentId, "/repo", "convex.json", initial)).toEqual({
      relativePath: "convex.json",
      contents: '{"nodeVersion":"22"}',
      byteLength: 20,
      truncated: false,
    });

    expect(
      confirmProjectFileQueryData(environmentId, "/repo", "convex.json", '{"nodeVersion":"22"}'),
    ).toBe(true);
    drainRegistryTasks();
    // With no preview open, the saved overlay stays after its unsaved mount is released.
    expect(getOptimisticProjectFileQueryData(environmentId, "/repo", "convex.json")?.contents).toBe(
      '{"nodeVersion":"22"}',
    );
  });
});
