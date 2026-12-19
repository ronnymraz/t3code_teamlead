import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class QualifyError extends Schema.TaggedError<QualifyError>()("QualifyError", {
  message: Schema.String,
}) {}

export interface CommandRecord {
  readonly command: string;
  readonly cwd: string;
  readonly exitCode: number;
  readonly output: string;
}

interface RunOptions {
  readonly cwd: string;
  /** Replaces the inherited environment when given. */
  readonly env?: Record<string, string>;
  readonly stdin?: Uint8Array;
  readonly timeout?: Duration.Input;
}

const tail = (text: string, max = 4000) => (text.length > max ? `…${text.slice(-max)}` : text);

/** Runs a command to its end and returns its exit code and output; a non-zero exit is an answer. */
export const run = Effect.fn("qualify.run")(
  function* (program: string, args: ReadonlyArray<string>, options: RunOptions) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(program, [...args], {
        cwd: options.cwd,
        ...(options.env === undefined ? {} : { env: options.env, extendEnv: false }),
        stdin: options.stdin === undefined ? "ignore" : "pipe",
        stdout: "pipe",
        stderr: "pipe",
        forceKillAfter: "3 seconds",
      }),
    );
    if (options.stdin !== undefined) {
      yield* Stream.make(options.stdin).pipe(Stream.run(child.stdin), Effect.forkScoped);
    }
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(child.stdout)),
        Stream.mkString(Stream.decodeText(child.stderr)),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.timeoutOrElse({
        duration: options.timeout ?? "10 minutes",
        orElse: () =>
          Effect.fail(
            new QualifyError({ message: `${program} ${args.join(" ")} did not finish in time` }),
          ),
      }),
    );
    return { stdout, stderr, exitCode: Number(exitCode) };
  },
  Effect.scoped,
  Effect.mapError((error) =>
    error._tag === "QualifyError" ? error : new QualifyError({ message: String(error) }),
  ),
);

/** Runs a command and keeps what a report needs to show it. */
export const record = Effect.fn("qualify.record")(function* (
  program: string,
  args: ReadonlyArray<string>,
  options: RunOptions,
) {
  const result = yield* run(program, args, options);
  return {
    ...result,
    record: {
      command: [program, ...args].join(" "),
      cwd: options.cwd,
      exitCode: result.exitCode,
      output: tail(`${result.stdout}${result.stderr}`.trim()),
    } satisfies CommandRecord,
  };
});

/** Like `run`, but a non-zero exit fails with the command's output. */
export const runOk = Effect.fn("qualify.runOk")(function* (
  program: string,
  args: ReadonlyArray<string>,
  options: RunOptions,
) {
  const result = yield* run(program, args, options);
  if (result.exitCode !== 0) {
    return yield* new QualifyError({
      message: `${program} ${args.slice(0, 4).join(" ")} exited with ${result.exitCode}: ${tail(
        (result.stderr.trim() || result.stdout.trim()).slice(-800),
        800,
      )}`,
    });
  }
  return result;
});

/** The PIDs below `root`, read from one `ps` listing: a tree by parent PID, never by name. */
export const descendants = Effect.fn("qualify.descendants")(function* (root: number) {
  const { stdout } = yield* runOk("ps", ["-A", "-o", "pid=,ppid="], { cwd: "/" });
  const children = new Map<number, Array<number>>();
  for (const line of stdout.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid === undefined || ppid === undefined || Number.isNaN(pid)) continue;
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const found: Array<number> = [];
  const visit = (pid: number) => {
    for (const child of children.get(pid) ?? []) {
      found.push(child);
      visit(child);
    }
  };
  visit(root);
  return found;
});

/** Which of `pids` still run. Signal 0 checks a PID without touching it. */
export const alive = (pids: ReadonlyArray<number>) =>
  Effect.sync(() =>
    pids.filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    }),
  );

/** Sends SIGKILL to PIDs captured from the server's own tree. */
export const killPids = (pids: ReadonlyArray<number>) =>
  Effect.sync(() => {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });

/** Command lines that name `text`, for the report only: nothing found here is signalled. */
export const processesNaming = Effect.fn("qualify.processesNaming")(function* (text: string) {
  const { stdout } = yield* runOk("ps", ["-A", "-o", "pid=,command="], { cwd: "/" });
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.includes(text) && !line.includes(" ps -A "));
});
