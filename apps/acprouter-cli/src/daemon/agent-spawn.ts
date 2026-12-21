/// <reference path="../cross-spawn.d.ts" />
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as acp from "@agentclientprotocol/sdk";
import spawn from "cross-spawn";
import { resolveAgentDistribution, type SpawnSpec } from "./agent-distribution";
import { streamFromChildProcess } from "./subprocess-stream";
import { terminateAgent } from "./terminate-agent";

export interface SpawnAndInitializeOptions {
  /** The pinned-registry slug to resolve and spawn (spec §8.2 — registry-only spawning). */
  registrySlug: string;
  /** Working directory for the spawned agent — local-only, never Router-supplied (spec §5.6/§8.2). */
  dir: string;
  log?: (line: string) => void;
  /** Same override seam as `BridgeAgentDeps.resolveDistribution` — tests only, see there for why. */
  resolveDistribution?: (registrySlug: string) => SpawnSpec | null;
  /**
   * Relayed straight through to the built-in ACP client app's own handler
   * slots, unset by callers (like the auth prober) that have no session to
   * relay updates for yet.
   */
  onSessionUpdate?: acp.ClientNotificationHandler<acp.SessionNotification>;
  onRequestPermission?: acp.ClientRequestHandler<
    acp.RequestPermissionRequest,
    acp.RequestPermissionResponse
  >;
  onElicitation?: acp.ClientRequestHandler<
    acp.CreateElicitationRequest,
    acp.CreateElicitationResponse
  >;
}

/**
 * ACP adapters are usually launched through `npx` on Windows. `npx` resolves
 * to a `.cmd` shim there, and Node otherwise gives that shim a visible
 * console window even when the bridge itself is running in the background.
 */
export function getAgentSpawnOptions(cwd: string): {
  cwd: string;
  stdio: ["pipe", "pipe", "pipe"];
  windowsHide: true;
} {
  return {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  };
}

export interface SpawnedAgent {
  registrySlug: string;
  spawnSpec: SpawnSpec;
  child: ChildProcessWithoutNullStreams;
  inner: acp.ClientConnection;
  initializeResult: acp.InitializeResponse;
}

/**
 * The "spawn + connect as an ACP client + initialize" step shared by
 * `bridge-agent.ts`'s per-session spawn (task #8) and this task's
 * connect-time auth prober — both need exactly the same registry-only
 * resolution, stdio piping, stderr logging, and `initialize` handshake; only
 * what happens after (a real `session/new`, vs. an auth probe's own
 * `session/new` attempt) differs, so that part stays with each caller.
 *
 * On failure (unresolvable slug, spawn error, or a rejected/malformed
 * `initialize`), the process and connection this function itself created are
 * cleaned up before the error is re-thrown — callers never inherit a
 * half-open child process to clean up on this path.
 */
export async function spawnAndInitializeAgent(
  options: SpawnAndInitializeOptions,
): Promise<SpawnedAgent> {
  const log = options.log ?? (() => {});
  const resolveDistribution = options.resolveDistribution ?? resolveAgentDistribution;

  const spawnSpec = resolveDistribution(options.registrySlug);
  if (!spawnSpec) {
    throw acp.RequestError.invalidParams(
      { registrySlug: options.registrySlug },
      `"${options.registrySlug}" is not in this machine's pinned ACP registry, or has no supported distribution`,
    );
  }

  log(`spawning ${spawnSpec.command} ${spawnSpec.args.join(" ")} (cwd=${options.dir})`);
  const sourceDirectory = path.dirname(fileURLToPath(import.meta.url));
  const packageRoot = existsSync(path.join(sourceDirectory, "../package.json"))
    ? path.resolve(sourceDirectory, "..")
    : path.resolve(sourceDirectory, "../..");
  const nativeEnv =
    options.registrySlug === "codex-acp"
      ? {
          ...process.env,
          ACPROUTER_CODEX_REAL_PATH: process.env.CODEX_PATH ?? "",
          ACPROUTER_CODEX_PROXY_NODE: process.execPath,
          CODEX_PATH: path.join(
            packageRoot,
            "bin",
            process.platform === "win32" ? "codex-app-server.cmd" : "codex-app-server.mjs",
          ),
        }
      : undefined;
  const child = spawn(spawnSpec.command, spawnSpec.args, {
    ...getAgentSpawnOptions(options.dir),
    ...(nativeEnv ? { env: nativeEnv } : {}),
  }) as ChildProcessWithoutNullStreams;
  child.stderr.on("data", (chunk: Buffer) => {
    log(`[${options.registrySlug} stderr] ${chunk.toString("utf8").trimEnd()}`);
  });

  let clientApp = acp.client({ name: "acprouter-cli-bridge" });
  if (options.onSessionUpdate) {
    clientApp = clientApp.onNotification(
      acp.methods.client.session.update,
      options.onSessionUpdate,
    );
  }
  if (options.onRequestPermission) {
    clientApp = clientApp.onRequest(
      acp.methods.client.session.requestPermission,
      options.onRequestPermission,
    );
  }
  if (options.onElicitation) {
    clientApp = clientApp.onRequest("elicitation/create", options.onElicitation);
  }
  const inner = clientApp.connect(streamFromChildProcess(child));

  try {
    const initializeResult = await inner.agent.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: options.onElicitation ? { elicitation: { form: {}, url: {} } } : {},
    });
    return { registrySlug: options.registrySlug, spawnSpec, child, inner, initializeResult };
  } catch (error) {
    await terminateAgent(child, log);
    inner.close(error instanceof Error ? error : new Error(String(error)));
    if (error instanceof acp.RequestError) throw error;
    throw acp.RequestError.internalError(
      { registrySlug: options.registrySlug },
      `spawned agent failed to initialize: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Kills the spawned process and closes its connection — safe to call even if both are already gone. */
export async function closeSpawnedAgent(spawned: SpawnedAgent): Promise<void> {
  await terminateAgent(spawned.child);
  spawned.inner.close(new Error("done with this agent process"));
}
