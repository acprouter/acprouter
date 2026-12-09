import { type ChildProcessWithoutNullStreams, execFile } from "node:child_process";
import path from "node:path";

const terminating = new WeakMap<ChildProcessWithoutNullStreams, Promise<void>>();

/** Terminate the process tree owned by this session without blocking the daemon. */
export function terminateAgent(
  child: ChildProcessWithoutNullStreams,
  log: (message: string) => void = (message) => console.error(message),
): Promise<void> {
  const pending = terminating.get(child);
  if (pending) return pending;
  if (child.exitCode !== null || child.signalCode !== null || child.killed)
    return Promise.resolve();

  const operation = (async () => {
    if (process.platform === "win32" && child.pid) {
      const taskkill = path.join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "taskkill.exe",
      );
      const error = await new Promise<Error | null>((resolve) => {
        execFile(
          taskkill,
          ["/PID", String(child.pid), "/T", "/F"],
          { windowsHide: true, timeout: 5000 },
          (err) => resolve(err),
        );
      });
      if (!error) return;
      log(
        `Failed to terminate agent process tree ${child.pid}: ${error.message}; attempting to terminate its parent.`,
      );
    }
    try {
      if (!child.kill()) log(`Failed to terminate agent process ${child.pid ?? "unknown"}.`);
    } catch (error) {
      log(`Failed to terminate agent process ${child.pid ?? "unknown"}: ${String(error)}`);
    }
  })();
  terminating.set(child, operation);
  void operation.finally(() => terminating.delete(child));
  return operation;
}
