import { type ChildProcessWithoutNullStreams, spawnSync } from "node:child_process";
import path from "node:path";

const terminating = new WeakSet<ChildProcessWithoutNullStreams>();

/** Terminate only the process tree created for this session. Windows command
 * shims add a cmd.exe parent, so killing that parent alone leaves the agent. */
export function terminateAgent(
  child: ChildProcessWithoutNullStreams,
  log: (message: string) => void = (message) => console.error(message),
): void {
  if (
    child.exitCode !== null ||
    child.signalCode !== null ||
    child.killed ||
    terminating.has(child)
  )
    return;
  terminating.add(child);
  if (process.platform === "win32" && child.pid) {
    const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    const result = spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
      timeout: 5000,
    });
    if (result.status === 0) return;
    log(
      `Failed to terminate agent process tree ${child.pid}: ${result.error?.message ?? `taskkill exited with code ${result.status}`}; attempting to terminate its parent.`,
    );
  }
  try {
    if (!child.kill()) log(`Failed to terminate agent process ${child.pid ?? "unknown"}.`);
  } catch (error) {
    log(`Failed to terminate agent process ${child.pid ?? "unknown"}: ${String(error)}`);
  }
}
