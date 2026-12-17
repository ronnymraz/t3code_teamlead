import type { ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseToml } from "smol-toml";

import { mediaFileRevision, openMediaFile, statMediaFile } from "../assets/MediaFile.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

const fixed = [".teamlead/memory/MEMORY.md", ".teamlead/rules.md", ".teamlead/config.toml"];
const topics = ".teamlead/memory/topics";
const sessions = ".teamlead/memory/sessions";
const maxBytes = 1024 * 1024;

function access(relativePath: string) {
  if (fixed.includes(relativePath)) return "edit";
  const slash = relativePath.lastIndexOf("/");
  const name = relativePath.slice(slash + 1);
  if (!name.isWellFormed() || !/^[^.\\/:\p{Cc}][^\\/:\p{Cc}]*\.md$/u.test(name)) return null;
  const folder = relativePath.slice(0, slash);
  if (folder === topics) return "edit";
  if (folder === sessions) return "read";
  return null;
}

class TeamleadProjectFileError extends Schema.TaggedError<TeamleadProjectFileError>()(
  "TeamleadProjectFileError",
  {
    reason: Schema.Literals([
      "denied",
      "read-only",
      "conflict",
      "too-large",
      "invalid-text",
      "invalid-toml",
      "io",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return `TeamLead project file operation failed (${this.reason}).`;
  }
}

interface FileRequest {
  readonly projectId: ProjectId;
  readonly relativePath: string;
}

interface Snapshot {
  readonly text: string;
  readonly sha256: string;
  readonly readOnly: boolean;
}

type Operation<A> = Effect.Effect<A, TeamleadProjectFileError>;

export class TeamleadProjectFiles extends Context.Service<
  TeamleadProjectFiles,
  {
    readonly list: (projectId: ProjectId) => Operation<ReadonlyArray<string>>;
    readonly read: (input: FileRequest) => Operation<Snapshot | null>;
    /** Save the exact UTF-8 source. A null revision only permits creation. */
    readonly write: (
      input: FileRequest & {
        readonly expectedSha256: string | null;
        readonly text: string;
      },
    ) => Operation<Snapshot>;
  }
>()("t3/project/TeamleadProjectFiles") {}

const denied = new TeamleadProjectFileError({ reason: "denied" });
const conflict = new TeamleadProjectFileError({ reason: "conflict" });
const isFileError = Schema.is(TeamleadProjectFileError);
const ioError = (cause: unknown) =>
  isFileError(cause) ? cause : new TeamleadProjectFileError({ reason: "io", cause });

function sameFile(a: FileSystem.File.Info, b: FileSystem.File.Info | null) {
  return (
    b !== null && b.dev === a.dev && Option.isSome(a.ino) && Option.getOrNull(b.ino) === a.ino.value
  );
}

const make = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const internal = yield* makeIsServerInternalPath;
  const home = yield* HostProcess.HomeDirectory;
  const writes = yield* KeyedLock.make<ProjectId>();

  const rootFor = Effect.fn("TeamleadProjectFiles.rootFor")(function* (projectId: ProjectId) {
    const project = Option.getOrNull(yield* projects.get(projectId));
    if (!project || project.projectId !== projectId) return yield* denied;
    const root = project.workspaceRoot;
    if (
      !path.isAbsolute(root) ||
      isNetworkPath(root) ||
      path.resolve(root) !== root ||
      path.dirname(root) === root ||
      root === home ||
      (yield* fs.realPath(root)) !== root ||
      (yield* fs.lstat(root)).type !== "Directory" ||
      (yield* internal(root))
    )
      return yield* denied;
    return root;
  });

  const entry = (target: string) =>
    fs.lstat(target).pipe(
      Effect.catchIf(
        (e) => e.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );

  const directory = Effect.fn("TeamleadProjectFiles.directory")(function* (
    root: string,
    relative: string,
    create = false,
  ) {
    let current = root;
    for (const part of relative.split("/")) {
      current = path.join(current, part);
      let info = yield* entry(current);
      if (!info && create) {
        yield* fs.makeDirectory(current, { mode: 0o700 }).pipe(
          Effect.catchIf(
            (e) => e.reason._tag === "AlreadyExists",
            () => Effect.void,
          ),
        );
        info = yield* fs.lstat(current);
      }
      if (!info) return null;
      if (info.type !== "Directory") return yield* denied;
    }
    if ((yield* fs.realPath(current)) !== current || (yield* internal(current)))
      return yield* denied;
    return current;
  });

  const regularFile = Effect.fn("TeamleadProjectFiles.regularFile")(function* (file: string) {
    const info = yield* entry(file);
    if (info && (info.type !== "File" || Option.getOrNull(info.nlink) !== 1n)) return yield* denied;
    return info;
  });

  const list: TeamleadProjectFiles["Service"]["list"] = Effect.fn("TeamleadProjectFiles.list")(
    function* (projectId) {
      const root = yield* rootFor(projectId);
      const result: string[] = [];
      for (const relative of fixed) {
        if (
          (yield* directory(root, path.dirname(relative))) &&
          (yield* regularFile(path.join(root, relative)))
        )
          result.push(relative);
      }
      for (const relative of [topics, sessions]) {
        const dir = yield* directory(root, relative);
        if (!dir) continue;
        for (const name of yield* fs.readDirectory(dir)) {
          const file = `${relative}/${name}`;
          if (access(file) && (yield* regularFile(path.join(dir, name)))) result.push(file);
        }
      }
      return result.sort();
    },
    Effect.mapError(ioError),
  );

  const load = Effect.fn("TeamleadProjectFiles.load")(function* (file: string) {
    const info = yield* regularFile(file);
    if (!info) return null;
    const opened = yield* openMediaFile(file, {
      device: String(info.dev),
      inode: String(Option.getOrNull(info.ino)),
    });
    if (!opened || opened.info.nlink !== 1n) return yield* denied;
    if (opened.info.size > maxBytes)
      return yield* new TeamleadProjectFileError({ reason: "too-large" });
    const bytes = new Uint8Array(Number(opened.info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = yield* Effect.tryPromise({
        try: () => opened.handle.read(bytes, offset, bytes.length - offset),
        catch: ioError,
      });
      if (!bytesRead) return yield* conflict;
      offset += bytesRead;
    }
    if (mediaFileRevision(opened.info) !== mediaFileRevision(yield* statMediaFile(file, opened)))
      return yield* conflict;
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      catch: (cause) => new TeamleadProjectFileError({ reason: "invalid-text", cause }),
    });
    if (text.includes("\0")) return yield* new TeamleadProjectFileError({ reason: "invalid-text" });
    return {
      text,
      sha256: Hex.encode(yield* digest.digest(Digest.sha256, bytes)),
      info,
    };
  }, Effect.scoped);

  const read: TeamleadProjectFiles["Service"]["read"] = Effect.fn("TeamleadProjectFiles.read")(
    function* ({ projectId, relativePath }) {
      const permission = access(relativePath);
      if (!permission) return yield* denied;
      const root = yield* rootFor(projectId);
      if (!(yield* directory(root, path.dirname(relativePath)))) return null;
      const file = yield* load(path.join(root, relativePath));
      return file && { text: file.text, sha256: file.sha256, readOnly: permission === "read" };
    },
    Effect.mapError(ioError),
  );

  const write: TeamleadProjectFiles["Service"]["write"] = Effect.fn("TeamleadProjectFiles.write")(
    function* ({ projectId, relativePath, text, expectedSha256 }) {
      const permission = access(relativePath);
      if (!permission) return yield* denied;
      if (permission === "read")
        return yield* new TeamleadProjectFileError({ reason: "read-only" });
      const root = yield* rootFor(projectId);
      if (!text.isWellFormed() || text.includes("\0"))
        return yield* new TeamleadProjectFileError({ reason: "invalid-text" });
      if (Buffer.byteLength(text) > maxBytes)
        return yield* new TeamleadProjectFileError({ reason: "too-large" });
      if (relativePath === ".teamlead/config.toml") {
        yield* Effect.try({
          try: () => parseToml(text.replace(/^\uFEFF/, "")),
          catch: () => new TeamleadProjectFileError({ reason: "invalid-toml" }),
        });
      }

      const folder = path.dirname(relativePath);
      const dir = yield* directory(root, folder, expectedSha256 === null);
      if (!dir) return yield* conflict;
      const target = path.join(root, relativePath);
      const before = yield* load(target);
      if ((before?.sha256 ?? null) !== expectedSha256) return yield* conflict;
      const bytes = new TextEncoder().encode(text);
      const snapshot = {
        text,
        sha256: Hex.encode(yield* digest.digest(Digest.sha256, bytes)),
        readOnly: false,
      };
      if (before?.sha256 === snapshot.sha256) return snapshot;

      // The shared atomic writer follows symlinks. Stage exclusively beside the target instead.
      const temp = path.join(dir, `.teamlead-${yield* random.uuidV4()}.tmp`);
      // Flush the directory after the staged name is gone. A sync error cannot undo publication.
      yield* Effect.addFinalizer((exit) =>
        Exit.isSuccess(exit)
          ? fs.open(dir, { flag: "r", noFollow: true }).pipe(
              Effect.flatMap((handle) => handle.sync),
              Effect.scoped,
              Effect.ignore({ log: true }),
            )
          : Effect.void,
      );
      const stage = yield* fs.open(temp, {
        flag: "wx",
        mode: before ? before.info.mode & 0o777 : 0o600,
      });
      const staged = yield* stage.stat;
      let renamed = false;
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          if (!renamed && sameFile(staged, yield* entry(temp))) yield* fs.remove(temp);
        }).pipe(Effect.ignore({ log: true })),
      );
      if ((yield* fs.realPath(temp)) !== temp || !sameFile(staged, yield* regularFile(temp)))
        return yield* denied;
      yield* stage.writeAll(bytes);
      yield* stage.sync;

      if ((yield* rootFor(projectId)) !== root || !(yield* directory(root, folder)))
        return yield* denied;
      if (before) {
        const current = yield* load(target);
        if (!current || current.sha256 !== expectedSha256 || current.info.mode !== before.info.mode)
          return yield* conflict;
      }
      if (!sameFile(staged, yield* regularFile(temp))) return yield* denied;
      if (before) {
        if (!sameFile(before.info, yield* regularFile(target))) return yield* conflict;
        yield* fs.rename(temp, target);
        renamed = true;
      } else {
        // link is an atomic create-if-absent, even if another editor just created the file.
        yield* fs.link(temp, target).pipe(
          Effect.catchIf(
            (e) => e.reason._tag === "AlreadyExists",
            () => Effect.fail(conflict),
          ),
        );
      }
      return snapshot;
    },
    Effect.scoped,
    Effect.uninterruptible,
    (operation, { projectId }) => writes.withLock(projectId, operation),
    Effect.mapError(ioError),
  );

  return TeamleadProjectFiles.of({ list, read, write });
});

export const layer = Layer.effect(TeamleadProjectFiles, make);
