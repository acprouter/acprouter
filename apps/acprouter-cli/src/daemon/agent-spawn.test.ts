import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeSpawnedAgent, spawnAndInitializeAgent } from "./agent-spawn";

const fixture = fileURLToPath(new URL("./__fixtures__/fake-stdio-agent.mjs", import.meta.url));
afterEach(() => {
  vi.unstubAllEnvs();
});
describe("agent command shim launch", () => {
  it.skipIf(process.platform !== "win32")(
    "terminates the agent behind a Windows command shim",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "acp tree "));
      const script = path.join(dir, "agent.cjs");
      const pidFile = path.join(dir, "pid.txt");
      const shim = path.join(dir, "agent-tree.cmd");
      writeFileSync(
        script,
        `require('fs').writeFileSync(process.env.TEST_AGENT_PID_FILE, String(process.pid));\nrequire('readline').createInterface({input:process.stdin}).on('line', line => { const msg = JSON.parse(line); process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:1,agentCapabilities:{}}})+'\\n'); });\nsetInterval(() => {}, 1000);`,
      );
      writeFileSync(shim, `@"${process.execPath}" "${script}"\r\n`);
      vi.stubEnv("TEST_AGENT_PID_FILE", pidFile);
      vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH ?? ""}`);
      let pid: number | undefined;
      try {
        const child = await spawnAndInitializeAgent({
          registrySlug: "claude-acp",
          dir,
          resolveDistribution: () => ({ command: "agent-tree", args: [] }),
        });
        pid = Number(readFileSync(pidFile, "utf8"));
        expect(pid).toBeGreaterThan(0);
        const agentPid = pid;
        await closeSpawnedAgent(child);
        await vi.waitFor(
          () => {
            expect(() => process.kill(agentPid, 0)).toThrow();
          },
          { timeout: 5000 },
        );
        pid = undefined;
      } finally {
        if (pid) {
          try {
            process.kill(pid);
          } catch {}
        }
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    },
  );
  it("initializes an agent launched through a command shim on PATH", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "acp shim "));
    const windows = process.platform === "win32";
    const shim = path.join(dir, windows ? "agent-test.cmd" : "agent-test");
    writeFileSync(
      shim,
      windows ? `@"${process.execPath}" "%~1"\r\n` : `#!/bin/sh\nexec "${process.execPath}" "$1"\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${dir}${path.delimiter}${process.env.PATH ?? ""}`);
    try {
      const child = await spawnAndInitializeAgent({
        registrySlug: "claude-acp",
        dir,
        resolveDistribution: () => ({ command: "agent-test", args: [fixture] }),
      });
      try {
        expect(child.initializeResult.protocolVersion).toBe(1);
      } finally {
        await closeSpawnedAgent(child);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
