import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  T3_PROJECT_FILE_NAMES,
  type T3ProjectFile,
  type T3ProjectFileName,
} from "@t3tools/contracts";
import { T3ProjectFileFromJson } from "@t3tools/shared/t3ProjectFile";

const decodeT3ProjectFileJson = Schema.decodeEffect(T3ProjectFileFromJson);

export class T3ProjectFileLoadError extends Schema.TaggedError<T3ProjectFileLoadError>()(
  "T3ProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} project file at ${this.filePath}.`;
  }
}

export class T3ProjectFileLoader extends Context.Service<
  T3ProjectFileLoader,
  {
    /** Never fails; missing/unreadable/invalid files return none, with debug logs for read and decode errors. */
    readonly load: (
      workspaceRoot: string,
    ) => Effect.Effect<Option.Option<T3ProjectFile & { readonly fileName: T3ProjectFileName }>>;
  }
>()("t3/project/T3ProjectFileLoader") {}

const logT3ProjectFileLoadError = (error: T3ProjectFileLoadError) =>
  Effect.logDebug(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: T3ProjectFileLoader["Service"]["load"] = Effect.fn("T3ProjectFileLoader.load")(
    function* (workspaceRoot) {
      // Keep precedence in sync with readGitProjectFile and the client's projectConfig atom.
      for (const fileName of T3_PROJECT_FILE_NAMES) {
        const filePath = path.join(workspaceRoot, fileName);
        const readError = (cause: unknown) =>
          new T3ProjectFileLoadError({ operation: "read", workspaceRoot, filePath, cause });
        // Only an absent entry permits fallback. A broken link, FIFO or invalid file still wins.
        const entry = yield* fileSystem.lstat(filePath).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed(null),
          ),
          Effect.mapError(readError),
        );
        if (entry === null) continue;
        const info =
          entry.type === "SymbolicLink"
            ? yield* fileSystem.stat(filePath).pipe(Effect.mapError(readError))
            : entry;
        if (info.type !== "File") return Option.none();
        const raw = yield* fileSystem.readFileString(filePath).pipe(Effect.mapError(readError));
        const file = yield* decodeT3ProjectFileJson(raw).pipe(
          Effect.mapError(
            (cause) =>
              new T3ProjectFileLoadError({ operation: "decode", workspaceRoot, filePath, cause }),
          ),
        );
        return Option.some({ ...file, fileName });
      }
      return Option.none();
    },
    Effect.catchTags({
      T3ProjectFileLoadError: (error) =>
        logT3ProjectFileLoadError(error).pipe(Effect.as(Option.none())),
    }),
  );

  return T3ProjectFileLoader.of({ load });
});

export const layer = Layer.effect(T3ProjectFileLoader, make);
