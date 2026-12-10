import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * `vp run dev` runs the dev runner under vite-plus's Node CLI, itself under the
 * `vp` binary. Neither passes SIGTERM on nor stops its task when it exits, so
 * signalling the `vp` PID would orphan the dev server. Completes once either
 * launcher is gone; never completes outside `vp run` or on Windows.
 */
export const awaitVpLauncherExit = Effect.fn("DevRunner.awaitVpLauncherExit")(function* (
  env: NodeJS.ProcessEnv,
) {
  if (env.VP_RUN !== "1" || (yield* HostProcess.Platform) === "win32") {
    return yield* Effect.never;
  }
  const cli = process.ppid;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const ps = (field: "ppid" | "comm", pid: number) =>
    spawner.string(ChildProcess.make("ps", ["-o", `${field}=`, "-p", String(pid)])).pipe(
      Effect.map((output) => output.trim()),
      Effect.orElseSucceed(() => ""),
    );
  const parent = Number(yield* ps("ppid", cli));
  // macOS prints the executable's full path.
  const parentName = parent > 1 ? (yield* ps("comm", parent)).split("/").pop() : undefined;
  const vp = parentName === "vp" ? parent : undefined;
  while (process.ppid === cli && (vp === undefined || isRunning(vp))) {
    yield* Effect.sleep("1 second");
  }
});
