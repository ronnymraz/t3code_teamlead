import type {
  ProjectId,
  ProjectScript,
  ServerSettings,
  T3ProjectFileScript,
} from "@t3tools/contracts";

type ProjectScriptSettings = Pick<
  ServerSettings,
  | "defaultProjectScripts"
  | "projectScriptOverrides"
  | "projectSettingsOverrides"
  | "projectSettingsFolded"
>;

export function resolveProjectScripts(
  settings: ProjectScriptSettings,
  project: { id: ProjectId; scripts: readonly ProjectScript[] },
): readonly ProjectScript[] {
  const override = settings.projectSettingsOverrides[project.id]?.defaultProjectScripts;
  if (override !== undefined) return override;
  if (settings.projectSettingsFolded) return settings.defaultProjectScripts;
  const legacy = settings.projectScriptOverrides[project.id];
  if (legacy === null) return settings.defaultProjectScripts;
  return legacy ?? (project.scripts.length > 0 ? project.scripts : settings.defaultProjectScripts);
}

interface ProjectScriptRuntimeEnvInput {
  project: {
    cwd: string;
  };
  worktreePath?: string | null;
  extraEnv?: Record<string, string>;
}

export function projectScriptCwd(input: {
  project: {
    cwd: string;
  };
  worktreePath?: string | null;
}): string {
  return input.worktreePath ?? input.project.cwd;
}

export function projectScriptRuntimeEnv(
  input: ProjectScriptRuntimeEnvInput,
): Record<string, string> {
  const env: Record<string, string> = {
    TEAMLEAD_APP_PROJECT_ROOT: input.project.cwd,
    T3CODE_PROJECT_ROOT: input.project.cwd,
  };
  if (input.worktreePath) {
    env.TEAMLEAD_APP_WORKTREE_PATH = input.worktreePath;
    env.T3CODE_WORKTREE_PATH = input.worktreePath;
  }
  if (input.extraEnv) {
    return { ...env, ...input.extraEnv };
  }
  return env;
}

export function setupProjectScript(scripts: readonly ProjectScript[]): ProjectScript | null {
  return scripts.find((script) => script.runOnWorktreeCreate) ?? null;
}

/** Whether a project file's action is already among the project's actions, as import judges it. */
export function projectScriptImported(
  scripts: readonly ProjectScript[],
  fileScript: Pick<T3ProjectFileScript, "name" | "command">,
) {
  return scripts.some(
    (script) =>
      script.command === fileScript.command ||
      script.name.toLowerCase() === fileScript.name.toLowerCase(),
  );
}

/**
 * The worktree setup action the project file declares while the project's actions have none, so
 * new worktrees skip setup until it is imported.
 */
export function unimportedSetupScript(
  scripts: readonly ProjectScript[],
  fileScripts: readonly T3ProjectFileScript[] | undefined,
): T3ProjectFileScript | undefined {
  if (setupProjectScript(scripts)) return undefined;
  return fileScripts?.find(
    (candidate) => candidate.runOnWorktreeCreate && !projectScriptImported(scripts, candidate),
  );
}

export function settleProjectScript(scripts: readonly ProjectScript[]): ProjectScript | null {
  return scripts.find((script) => script.runOnSettle === true) ?? null;
}

/**
 * Leading spaces omit scripts from Bash history with ignorespace/ignoreboth,
 * zsh with HIST_IGNORE_SPACE, and fish. Only the first line is prefixed, so later
 * entries from multiline input may still enter history. PowerShell/PSReadLine history is not suppressed.
 */
export function projectScriptTerminalInput(command: string): string {
  return ` ${command}\r`;
}
