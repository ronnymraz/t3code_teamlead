import {
  T3_PROJECT_FILE_NAME,
  LEGACY_T3_PROJECT_FILE_NAME,
  type T3ProjectFileName,
  type EnvironmentId,
  type T3ProjectFile,
  type T3ProjectFileScript,
} from "@t3tools/contracts";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";

import { getProjectConfigQueryAtom } from "~/components/files/projectFilesQueryState";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { useEnvironmentQuery } from "~/state/query";

const NO_SCRIPTS: ReadonlyArray<T3ProjectFileScript> = [];

export interface T3ProjectFileState {
  fileName: T3ProjectFileName;
  status: "loading" | "missing" | "invalid" | "valid";
  file: T3ProjectFile | null;
  scripts: ReadonlyArray<T3ProjectFileScript>;
  refresh: () => void;
}

export function useT3ProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): T3ProjectFileState {
  const access = useFilesystemReadAccess(environmentId);
  const query = useEnvironmentQuery(
    cwd !== null && access.canReadFiles ? getProjectConfigQueryAtom(environmentId, cwd) : null,
  );
  const fileName =
    query.data?.relativePath === LEGACY_T3_PROJECT_FILE_NAME
      ? LEGACY_T3_PROJECT_FILE_NAME
      : T3_PROJECT_FILE_NAME;
  const contents =
    query.data && query.data.exists !== false && !query.data.truncated ? query.data.contents : null;
  const isPending = access.isPending || query.isPending;
  const refresh = query.refresh;
  if (contents === null) {
    return {
      fileName,
      status: isPending ? "loading" : "missing",
      file: null,
      scripts: NO_SCRIPTS,
      refresh,
    } as const;
  }
  const file = parseT3ProjectFile(contents);
  if (file === null) {
    return { fileName, status: "invalid", file: null, scripts: NO_SCRIPTS, refresh } as const;
  }
  return { fileName, status: "valid", file, scripts: file.scripts ?? NO_SCRIPTS, refresh } as const;
}
