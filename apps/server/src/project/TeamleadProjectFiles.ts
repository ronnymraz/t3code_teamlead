import { ProjectId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseToml } from "smol-toml";

import { mediaFileRevision, openMediaFile, statMediaFile } from "../assets/MediaFile.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

const fixed = [
  ".teamlead/memory/MEMORY.md",
  ".teamlead/memory/REFERENCE.md",
  ".teamlead/rules.md",
  ".teamlead/config.toml",
];
const topics = ".teamlead/memory/topics";
const sessions = ".teamlead/memory/sessions";
const maxBytes = 1024 * 1024;
const stageLifetimeMs = 24 * 60 * 60 * 1000;
const isStageId = Schema.is(Schema.String.check(Schema.isUUID(4)));

function isStage(name: string) {
  return (
    name.startsWith(".teamlead-") &&
    name.endsWith(".tmp") &&
    isStageId(name.slice(".teamlead-".length, -4))
  );
}

// v1 parses one assignment per line, stops strings at the first quote and ignores headers.
function isFlatConfig(text: string) {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (
      !/^[A-Za-z_]\w*\s*=\s*(?:"[^"\\]*"|true|false|[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*(?:#.*)?$/u.test(
        line,
      )
    )
      return false;
  }
  return true;
}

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

export class TeamleadProjectFileError extends Schema.TaggedError<TeamleadProjectFileError>()(
  "TeamleadProjectFileError",
  {
    projectId: ProjectId,
    operation: Schema.Literals(["list", "read", "write"]),
    relativePath: Schema.NullOr(Schema.String),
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
  static io(request: FileOperation) {
    return (cause: unknown) =>
      isTeamleadProjectFileError(cause)
        ? cause
        : new TeamleadProjectFileError({ ...request, reason: "io", cause });
  }

  override get message() {
    return `TeamLead project file operation failed (${this.reason}).`;
  }
}

export const isTeamleadProjectFileError = Schema.is(TeamleadProjectFileError);
type FileOperation = Pick<TeamleadProjectFileError, "projectId" | "operation" | "relativePath">;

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

function sameFile(a: FileSystem.File.Info, b: FileSystem.File.Info | null) {
  return (
    b !== null && b.dev === a.dev && Option.isSome(a.ino) && Option.getOrNull(b.ino) === a.ino.value
  );
}

function sameSingleFile(expected: FileSystem.File.Info, actual: FileSystem.File.Info | null) {
  return (
    actual?.type === "File" && Option.getOrNull(actual.nlink) === 1n && sameFile(expected, actual)
  );
}

function isStaleStage(info: FileSystem.File.Info, staleBefore: number) {
  return (
    Option.getOrNull(info.nlink) === 1n &&
    Option.isSome(info.mtime) &&
    info.mtime.value.getTime() < staleBefore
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
  const realHome = yield* fs.realPath(home).pipe(Effect.orElseSucceed(() => home));
  const platform = yield* HostProcess.Platform;
  const locks = yield* KeyedLock.make<ProjectId>();

  const rootFor = Effect.fn("TeamleadProjectFiles.rootFor")(function* (request: FileOperation) {
    const { projectId } = request;
    const project = Option.getOrNull(yield* projects.get(projectId));
    if (!project || project.projectId !== projectId)
      return yield* new TeamleadProjectFileError({ ...request, reason: "denied" });
    const registered = project.workspaceRoot;
    if (
      !path.isAbsolute(registered) ||
      isNetworkPath(registered) ||
      path.resolve(registered) !== registered ||
      registered === home
    )
      return yield* new TeamleadProjectFileError({ ...request, reason: "denied" });
    const root = yield* fs.realPath(registered);
    if (
      isNetworkPath(root) ||
      path.dirname(root) === root ||
      root === realHome ||
      (yield* fs.lstat(root)).type !== "Directory" ||
      (yield* internal(root))
    )
      return yield* new TeamleadProjectFileError({ ...request, reason: "denied" });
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
    request: FileOperation,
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
      if (info.type !== "Directory") {
        if (request.operation === "list") return null;
        return yield* new TeamleadProjectFileError({ ...request, reason: "denied" });
      }
    }
    if ((yield* fs.realPath(current)) !== current || (yield* internal(current)))
      return yield* new TeamleadProjectFileError({ ...request, reason: "denied" });
    return current;
  });

  const removeStage = Effect.fn("TeamleadProjectFiles.removeStage")(function* (
    temp: string,
    expected: FileSystem.File.Info,
    staleBefore?: number,
  ) {
    if ((yield* fs.realPath(path.dirname(temp))) !== path.dirname(temp)) return false;
    const info = yield* entry(temp);
    if (
      !info ||
      info.type !== "File" ||
      !sameFile(expected, info) ||
      (staleBefore !== undefined && !isStaleStage(info, staleBefore))
    )
      return false;
    yield* fs.remove(temp);
    return true;
  });

  const scanStages = Effect.fn("TeamleadProjectFiles.scanStages")(function* (
    dir: string,
    names: ReadonlyArray<string>,
    staleBefore?: number,
  ) {
    const linked = new Map<bigint, string>();
    for (const name of names) {
      if (!isStage(name)) continue;
      const temp = path.join(dir, name);
      const info = yield* entry(temp);
      if (info?.type !== "File") continue;
      if (Option.getOrNull(info.nlink) === 2n && Option.isSome(info.ino))
        linked.set(info.ino.value, temp);
      else if (staleBefore !== undefined && isStaleStage(info, staleBefore))
        yield* removeStage(temp, info, staleBefore).pipe(Effect.ignore({ log: true }));
    }
    return linked;
  });

  const regularFile = Effect.fn("TeamleadProjectFiles.regularFile")(function* (
    request: FileOperation,
    file: string,
    stages?: ReadonlyMap<bigint, string>,
  ) {
    let info = yield* entry(file);
    if (!info) return null;
    // A crash between link and unlink leaves exactly two names for the staged inode.
    if (
      info.type === "File" &&
      Option.getOrNull(info.nlink) === 2n &&
      Option.isSome(info.ino) &&
      (request.relativePath === null || access(request.relativePath) === "edit")
    ) {
      const dir = path.dirname(file);
      const linked = stages ?? (yield* scanStages(dir, yield* fs.readDirectory(dir)));
      const temp = linked.get(info.ino.value);
      if (temp) {
        const remove = removeStage(temp, info);
        if (request.operation === "list") yield* remove.pipe(Effect.ignore({ log: true }));
        else yield* remove;
      }
      info = yield* entry(file);
    }
    if (info?.type === "File" && Option.getOrNull(info.nlink) === 1n) return info;
    if (request.operation === "list") return null;
    return yield* new TeamleadProjectFileError({ ...request, reason: "denied" });
  });

  // Readers can repair interrupted creates, so they share the writer's critical section.
  function run<A, E>(operation: Effect.Effect<A, E>, request: FileOperation) {
    return locks
      .withLock(request.projectId, operation)
      .pipe(Effect.mapError(TeamleadProjectFileError.io(request)));
  }

  // The public methods trace these operations and supply only safe request fields to errors.
  const list = Effect.fnUntraced(function* (request: FileOperation) {
    const root = yield* rootFor(request);
    const result: string[] = [];
    const staleBefore = (yield* Clock.currentTimeMillis) - stageLifetimeMs;
    for (const relative of [".teamlead", ".teamlead/memory", topics, sessions]) {
      const dir = yield* directory(request, root, relative);
      if (!dir) continue;
      const names = yield* fs.readDirectory(dir);
      const stages =
        relative === sessions
          ? new Map<bigint, string>()
          : yield* scanStages(dir, names, staleBefore);
      for (const name of names) {
        const file = relative + "/" + name;
        if (!access(file)) continue;
        const info = yield* regularFile(request, path.join(dir, name), stages);
        if (info && info.size <= maxBytes) result.push(file);
      }
    }
    return result.sort();
  }, run);

  const load = Effect.fn("TeamleadProjectFiles.load")(function* (
    request: FileOperation,
    file: string,
  ) {
    const info = yield* regularFile(request, file);
    if (!info) return null;
    const opened = yield* openMediaFile(file, {
      device: String(info.dev),
      inode: String(Option.getOrNull(info.ino)),
    });
    if (!opened || opened.info.nlink !== 1n)
      return yield* new TeamleadProjectFileError({ ...request, reason: "denied" });
    if (opened.info.size > maxBytes)
      return yield* new TeamleadProjectFileError({ ...request, reason: "too-large" });
    const bytes = new Uint8Array(Number(opened.info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = yield* Effect.tryPromise({
        try: () => opened.handle.read(bytes, offset, bytes.length - offset),
        catch: TeamleadProjectFileError.io(request),
      });
      if (!bytesRead)
        return yield* new TeamleadProjectFileError({ ...request, reason: "conflict" });
      offset += bytesRead;
    }
    if (mediaFileRevision(opened.info) !== mediaFileRevision(yield* statMediaFile(file, opened)))
      return yield* new TeamleadProjectFileError({ ...request, reason: "conflict" });
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      catch: (cause) => new TeamleadProjectFileError({ ...request, reason: "invalid-text", cause }),
    });
    if (text.includes("\0"))
      return yield* new TeamleadProjectFileError({ ...request, reason: "invalid-text" });
    return {
      text,
      sha256: Hex.encode(yield* digest.digest(Digest.sha256, bytes)),
      info,
    };
  }, Effect.scoped);

  const read = Effect.fnUntraced(function* (request: FileOperation & FileRequest) {
    const { relativePath } = request;
    const permission = access(relativePath);
    if (!permission) return yield* new TeamleadProjectFileError({ ...request, reason: "denied" });
    const root = yield* rootFor(request);
    if (!(yield* directory(request, root, path.dirname(relativePath)))) return null;
    const file = yield* load(request, path.join(root, relativePath));
    return file && { text: file.text, sha256: file.sha256, readOnly: permission === "read" };
  }, run);

  const write = Effect.fnUntraced(
    function* (request: FileOperation & FileRequest, text: string, expectedSha256: string | null) {
      const { relativePath } = request;
      const permission = access(relativePath);
      if (!permission) return yield* new TeamleadProjectFileError({ ...request, reason: "denied" });
      if (permission === "read")
        return yield* new TeamleadProjectFileError({ ...request, reason: "read-only" });
      const root = yield* rootFor(request);
      if (!text.isWellFormed() || text.includes("\0"))
        return yield* new TeamleadProjectFileError({ ...request, reason: "invalid-text" });
      if (Buffer.byteLength(text) > maxBytes)
        return yield* new TeamleadProjectFileError({ ...request, reason: "too-large" });
      if (relativePath === ".teamlead/config.toml") {
        if (!isFlatConfig(text))
          return yield* new TeamleadProjectFileError({ ...request, reason: "invalid-toml" });
        yield* Effect.try({
          try: () => parseToml(text.replace(/^\uFEFF/, "")),
          catch: (cause) =>
            new TeamleadProjectFileError({ ...request, reason: "invalid-toml", cause }),
        });
      }

      const folder = path.dirname(relativePath);
      const dir = yield* directory(request, root, folder, expectedSha256 === null);
      if (!dir) return yield* new TeamleadProjectFileError({ ...request, reason: "conflict" });
      const target = path.join(root, relativePath);
      const before = yield* load(request, target);
      if ((before?.sha256 ?? null) !== expectedSha256)
        return yield* new TeamleadProjectFileError({ ...request, reason: "conflict" });
      const bytes = new TextEncoder().encode(text);
      const snapshot = {
        text,
        sha256: Hex.encode(yield* digest.digest(Digest.sha256, bytes)),
        readOnly: false,
      };
      if (before?.sha256 === snapshot.sha256) return snapshot;

      // The shared atomic writer follows symlinks. Stage exclusively beside the target instead.
      const temp = path.join(dir, `.teamlead-${yield* random.uuidV4()}.tmp`);
      const stage = yield* fs.open(temp, {
        flag: "wx",
        mode: before ? before.info.mode & 0o777 : 0o666,
      });
      const staged = yield* stage.stat;
      let cleanup = true;
      yield* Effect.addFinalizer(() =>
        cleanup ? removeStage(temp, staged).pipe(Effect.ignore({ log: true })) : Effect.void,
      );
      if ((yield* fs.realPath(temp)) !== temp || !sameSingleFile(staged, yield* entry(temp)))
        return yield* new TeamleadProjectFileError({ ...request, reason: "denied" });
      yield* stage.writeAll(bytes);
      if (before && (staged.mode & 0o777) !== (before.info.mode & 0o777)) {
        // Restore bits masked by umask on the verified inode, never through a replaceable path.
        const opened = yield* openMediaFile(temp, {
          device: String(staged.dev),
          inode: String(Option.getOrNull(staged.ino)),
        });
        if (!opened || opened.info.nlink !== 1n)
          return yield* new TeamleadProjectFileError({ ...request, reason: "denied" });
        yield* Effect.tryPromise({
          try: () => opened.handle.chmod(before.info.mode & 0o777),
          catch: TeamleadProjectFileError.io(request),
        });
      }
      yield* stage.sync;

      if ((yield* rootFor(request)) !== root || !(yield* directory(request, root, folder)))
        return yield* new TeamleadProjectFileError({ ...request, reason: "denied" });
      if (before) {
        const current = yield* load(request, target);
        if (!current || current.sha256 !== expectedSha256 || current.info.mode !== before.info.mode)
          return yield* new TeamleadProjectFileError({ ...request, reason: "conflict" });
      }
      if (!sameSingleFile(staged, yield* entry(temp)))
        return yield* new TeamleadProjectFileError({ ...request, reason: "denied" });
      if (before) {
        if (!sameSingleFile(before.info, yield* entry(target)))
          return yield* new TeamleadProjectFileError({ ...request, reason: "conflict" });
        yield* fs.rename(temp, target);
      } else {
        // link is an atomic create-if-absent, even if another editor just created the file.
        yield* fs.link(temp, target).pipe(
          Effect.catchIf(
            (e) => e.reason._tag === "AlreadyExists",
            () => Effect.fail(new TeamleadProjectFileError({ ...request, reason: "conflict" })),
          ),
        );
        if (!(yield* removeStage(temp, staged)) || !sameSingleFile(staged, yield* entry(target)))
          return yield* new TeamleadProjectFileError({ ...request, reason: "conflict" });
      }
      cleanup = false;
      // Windows does not support opening a directory for fsync.
      if (platform !== "win32") {
        const parent = yield* fs.open(dir, { flag: "r", noFollow: true });
        yield* parent.sync;
      }
      return snapshot;
    },
    Effect.scoped,
    Effect.uninterruptible,
    run,
  );

  return TeamleadProjectFiles.of({
    list: Effect.fn("TeamleadProjectFiles.list")((projectId) =>
      list({ projectId, operation: "list", relativePath: null }),
    ),
    read: Effect.fn("TeamleadProjectFiles.read")(({ projectId, relativePath }) =>
      read({ projectId, operation: "read", relativePath }),
    ),
    write: Effect.fn("TeamleadProjectFiles.write")(
      ({ projectId, relativePath, text, expectedSha256 }) =>
        write({ projectId, operation: "write", relativePath }, text, expectedSha256),
    ),
  });
});

export const layer = Layer.effect(TeamleadProjectFiles, make);
