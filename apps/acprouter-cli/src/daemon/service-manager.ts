import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export const SYSTEMD_UNIT_NAME = "acprouter.service";
export const LAUNCHD_LABEL = "com.acprouter.bridge";
export const WINDOWS_TASK_NAME = "ACP Router Bridge";

export type ServiceManagerKind = "systemd-user" | "launchd-user" | "scheduled-task";

export interface ServiceCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface ServiceManagerDependencies {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  userHome?: string;
  uid?: () => number;
  runCommand?: (command: string, args: string[]) => ServiceCommandResult;
}

export interface PersistentServiceSpec {
  home: string;
  workingDirectory: string;
  executable: string;
  cliEntry: string;
  logPath: string;
}

export interface PersistentServiceStatus {
  manager: ServiceManagerKind | null;
  installed: boolean;
  enabled: boolean | null;
  running: boolean | null;
  definitionPath: string | null;
  error?: string;
}

export interface PersistentServiceAction {
  manager: ServiceManagerKind;
  definitionPath: string | null;
  action: "installed" | "uninstalled" | "started" | "stopped" | "restarted";
}

const DEFAULT_ENV = process.env;

function defaultRunCommand(command: string, args: string[]): ServiceCommandResult {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function dependencies(overrides: ServiceManagerDependencies = {}) {
  return {
    platform: overrides.platform ?? platform(),
    env: overrides.env ?? DEFAULT_ENV,
    userHome: overrides.userHome ?? homedir(),
    uid: overrides.uid ?? (() => userInfo().uid),
    runCommand: overrides.runCommand ?? defaultRunCommand,
  };
}

export function resolveServiceManager(
  overrides: ServiceManagerDependencies = {},
): ServiceManagerKind | null {
  const current = dependencies(overrides).platform;
  if (current === "linux") return "systemd-user";
  if (current === "darwin") return "launchd-user";
  if (current === "win32") return "scheduled-task";
  return null;
}

function serviceDefinitionPath(
  manager: ServiceManagerKind,
  deps: ReturnType<typeof dependencies>,
): string | null {
  switch (manager) {
    case "systemd-user": {
      const configHome = deps.env.XDG_CONFIG_HOME;
      const root =
        configHome && isAbsolute(configHome) ? configHome : join(deps.userHome, ".config");
      return join(root, "systemd", "user", SYSTEMD_UNIT_NAME);
    }
    case "launchd-user":
      return join(deps.userHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
    case "scheduled-task":
      return null;
  }
}

function quoteSystemdArg(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function escapeSystemdPath(value: string): string {
  return value.replaceAll("\\", "\\x5c").replaceAll(" ", "\\x20").replaceAll("\t", "\\x09");
}

function quoteWindowsArg(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function systemdUnit(spec: PersistentServiceSpec): string {
  return `[Unit]\nDescription=ACP Router local bridge\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=simple\nExecStart=${quoteSystemdArg(spec.executable)} ${quoteSystemdArg(spec.cliEntry)} __run-bridge\nEnvironment=ACPROUTER_HOME=${escapeSystemdPath(spec.home)}\nWorkingDirectory=${escapeSystemdPath(spec.workingDirectory)}\nRestart=always\nRestartSec=5\nKillMode=control-group\n\n[Install]\nWantedBy=default.target\n`;
}

function launchdPlist(spec: PersistentServiceSpec): string {
  const argument = (value: string) => `    <string>${xmlEscape(value)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>${LAUNCHD_LABEL}</string>\n  <key>ProgramArguments</key>\n  <array>\n${argument(spec.executable)}\n${argument(spec.cliEntry)}\n${argument("__run-bridge")}\n  </array>\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>ACPROUTER_HOME</key>\n    <string>${xmlEscape(spec.home)}</string>\n  </dict>\n  <key>WorkingDirectory</key>\n  <string>${xmlEscape(spec.workingDirectory)}</string>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n  <key>Umask</key>\n  <integer>63</integer>\n  <key>StandardOutPath</key>\n  <string>${xmlEscape(spec.logPath)}</string>\n  <key>StandardErrorPath</key>\n  <string>${xmlEscape(spec.logPath)}</string>\n</dict>\n</plist>\n`;
}

function taskCommand(spec: PersistentServiceSpec): string {
  return [quoteWindowsArg(spec.executable), quoteWindowsArg(spec.cliEntry), "__run-bridge"].join(
    " ",
  );
}

export function renderServiceDefinition(
  manager: ServiceManagerKind,
  spec: PersistentServiceSpec,
): string {
  if (manager === "systemd-user") return systemdUnit(spec);
  if (manager === "launchd-user") return launchdPlist(spec);
  return taskCommand(spec);
}

function commandSucceeded(result: ServiceCommandResult): boolean {
  return result.status === 0 && !result.error;
}

function describeCommandFailure(
  command: string,
  args: string[],
  result: ServiceCommandResult,
): string {
  const detail =
    result.stderr.trim() || result.stdout.trim() || result.error?.message || "unknown error";
  return `${command} ${args.join(" ")} failed: ${detail}`;
}

function runOrThrow(
  deps: ReturnType<typeof dependencies>,
  command: string,
  args: string[],
  ignoredStatuses: number[] = [],
): ServiceCommandResult {
  const result = deps.runCommand(command, args);
  if (!commandSucceeded(result) && !ignoredStatuses.includes(result.status ?? -1)) {
    throw new Error(describeCommandFailure(command, args, result));
  }
  return result;
}

function writeDefinition(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows does not expose POSIX mode bits. The scheduled task still uses
    // the current user and does not copy credentials into its definition.
  }
}

function removeDefinition(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function launchdTarget(deps: ReturnType<typeof dependencies>): string {
  return `gui/${deps.uid()}/${LAUNCHD_LABEL}`;
}

function launchdBootstrap(
  deps: ReturnType<typeof dependencies>,
  definitionPath: string,
  ignoredStatuses: number[] = [],
): void {
  runOrThrow(
    deps,
    "launchctl",
    ["bootstrap", `gui/${deps.uid()}`, definitionPath],
    ignoredStatuses,
  );
}

function serviceDefinitionExists(
  manager: ServiceManagerKind,
  deps: ReturnType<typeof dependencies>,
): boolean {
  const path = serviceDefinitionPath(manager, deps);
  return path ? existsSync(path) : scheduledTaskExists(deps);
}

function scheduledTaskExists(deps: ReturnType<typeof dependencies>): boolean {
  const result = deps.runCommand("schtasks.exe", [
    "/Query",
    "/TN",
    WINDOWS_TASK_NAME,
    "/FO",
    "CSV",
    "/NH",
  ]);
  return commandSucceeded(result);
}

function systemdStatus(
  deps: ReturnType<typeof dependencies>,
  definitionPath: string,
): PersistentServiceStatus {
  const installed = existsSync(definitionPath);
  if (!installed) {
    return {
      manager: "systemd-user",
      installed: false,
      enabled: false,
      running: false,
      definitionPath,
    };
  }
  const enabledResult = deps.runCommand("systemctl", ["--user", "is-enabled", SYSTEMD_UNIT_NAME]);
  const activeResult = deps.runCommand("systemctl", ["--user", "is-active", SYSTEMD_UNIT_NAME]);
  const commandError = enabledResult.error ?? activeResult.error;
  return {
    manager: "systemd-user",
    installed: true,
    enabled: commandError ? null : enabledResult.stdout.trim() === "enabled",
    running: commandError ? null : activeResult.stdout.trim() === "active",
    definitionPath,
    ...(commandError ? { error: commandError.message } : {}),
  };
}

function launchdStatus(
  deps: ReturnType<typeof dependencies>,
  definitionPath: string,
): PersistentServiceStatus {
  const installed = existsSync(definitionPath);
  if (!installed) {
    return {
      manager: "launchd-user",
      installed: false,
      enabled: false,
      running: false,
      definitionPath,
    };
  }
  const result = deps.runCommand("launchctl", ["print", launchdTarget(deps)]);
  return {
    manager: "launchd-user",
    installed: true,
    enabled: true,
    running: commandSucceeded(result),
    definitionPath,
    ...(result.error ? { error: result.error.message } : {}),
  };
}

function scheduledTaskStatus(deps: ReturnType<typeof dependencies>): PersistentServiceStatus {
  const result = deps.runCommand("schtasks.exe", [
    "/Query",
    "/TN",
    WINDOWS_TASK_NAME,
    "/FO",
    "CSV",
    "/NH",
  ]);
  const installed = commandSucceeded(result);
  const output = `${result.stdout}\n${result.stderr}`.toLowerCase();
  return {
    manager: "scheduled-task",
    installed,
    enabled: installed,
    running: installed ? output.includes("running") : false,
    definitionPath: null,
    ...(result.error ? { error: result.error.message } : {}),
  };
}

export function readPersistentServiceStatus(
  overrides: ServiceManagerDependencies = {},
): PersistentServiceStatus {
  const deps = dependencies(overrides);
  const manager = resolveServiceManager(overrides);
  if (!manager) {
    return {
      manager: null,
      installed: false,
      enabled: null,
      running: null,
      definitionPath: null,
      error: `Unsupported platform: ${deps.platform}`,
    };
  }
  const definitionPath = serviceDefinitionPath(manager, deps);
  if (manager === "systemd-user") return systemdStatus(deps, definitionPath as string);
  if (manager === "launchd-user") return launchdStatus(deps, definitionPath as string);
  return scheduledTaskStatus(deps);
}

function assertSupported(overrides: ServiceManagerDependencies): {
  deps: ReturnType<typeof dependencies>;
  manager: ServiceManagerKind;
} {
  const deps = dependencies(overrides);
  const manager = resolveServiceManager(overrides);
  if (!manager)
    throw new Error(`Unsupported platform for native service installation: ${deps.platform}`);
  return { deps, manager };
}

export function installPersistentService(
  spec: PersistentServiceSpec,
  overrides: ServiceManagerDependencies = {},
): PersistentServiceAction {
  const { deps, manager } = assertSupported(overrides);
  const definitionPath = serviceDefinitionPath(manager, deps);
  if (manager === "systemd-user") {
    writeDefinition(definitionPath as string, systemdUnit(spec));
    runOrThrow(deps, "systemctl", ["--user", "daemon-reload"]);
    runOrThrow(deps, "systemctl", ["--user", "enable", SYSTEMD_UNIT_NAME]);
    runOrThrow(deps, "systemctl", ["--user", "restart", SYSTEMD_UNIT_NAME]);
  } else if (manager === "launchd-user") {
    writeDefinition(definitionPath as string, launchdPlist(spec));
    const target = launchdTarget(deps);
    runOrThrow(deps, "launchctl", ["bootout", target], [3, 36, 78]);
    launchdBootstrap(deps, definitionPath as string);
    runOrThrow(deps, "launchctl", ["kickstart", "-k", target]);
  } else {
    runOrThrow(deps, "schtasks.exe", [
      "/Create",
      "/TN",
      WINDOWS_TASK_NAME,
      "/TR",
      taskCommand(spec),
      "/SC",
      "ONLOGON",
      "/RL",
      "LIMITED",
      "/F",
    ]);
    runOrThrow(deps, "schtasks.exe", ["/Run", "/TN", WINDOWS_TASK_NAME]);
  }
  return { manager, definitionPath, action: "installed" };
}

export function startPersistentService(
  overrides: ServiceManagerDependencies = {},
): PersistentServiceAction {
  const { deps, manager } = assertSupported(overrides);
  const definitionPath = serviceDefinitionPath(manager, deps);
  if (!serviceDefinitionExists(manager, deps)) {
    throw new Error("ACP Router native service is not installed. Run acprouter install first.");
  }
  if (manager === "systemd-user") {
    runOrThrow(deps, "systemctl", ["--user", "start", SYSTEMD_UNIT_NAME]);
  } else if (manager === "launchd-user") {
    const path = definitionPath as string;
    const target = launchdTarget(deps);
    const loaded = deps.runCommand("launchctl", ["print", target]);
    if (!commandSucceeded(loaded)) launchdBootstrap(deps, path);
    runOrThrow(deps, "launchctl", ["kickstart", "-k", target]);
  } else {
    runOrThrow(deps, "schtasks.exe", ["/Run", "/TN", WINDOWS_TASK_NAME]);
  }
  return { manager, definitionPath, action: "started" };
}

export function stopPersistentService(
  overrides: ServiceManagerDependencies = {},
): PersistentServiceAction {
  const { deps, manager } = assertSupported(overrides);
  const definitionPath = serviceDefinitionPath(manager, deps);
  if (!serviceDefinitionExists(manager, deps)) {
    return { manager, definitionPath, action: "stopped" };
  }
  if (manager === "systemd-user") {
    runOrThrow(deps, "systemctl", ["--user", "stop", SYSTEMD_UNIT_NAME], [5]);
  } else if (manager === "launchd-user") {
    runOrThrow(deps, "launchctl", ["bootout", launchdTarget(deps)], [3, 36, 78]);
  } else {
    runOrThrow(deps, "schtasks.exe", ["/End", "/TN", WINDOWS_TASK_NAME], [1, 2]);
  }
  return { manager, definitionPath, action: "stopped" };
}

export function restartPersistentService(
  overrides: ServiceManagerDependencies = {},
): PersistentServiceAction {
  const { deps, manager } = assertSupported(overrides);
  const definitionPath = serviceDefinitionPath(manager, deps);
  if (!serviceDefinitionExists(manager, deps)) {
    throw new Error("ACP Router native service is not installed. Run acprouter install first.");
  }
  if (manager === "systemd-user") {
    runOrThrow(deps, "systemctl", ["--user", "restart", SYSTEMD_UNIT_NAME]);
  } else if (manager === "launchd-user") {
    const target = launchdTarget(deps);
    const result = deps.runCommand("launchctl", ["kickstart", "-k", target]);
    if (!commandSucceeded(result)) {
      launchdBootstrap(deps, definitionPath as string);
      runOrThrow(deps, "launchctl", ["kickstart", "-k", target]);
    }
  } else {
    runOrThrow(deps, "schtasks.exe", ["/End", "/TN", WINDOWS_TASK_NAME], [1, 2]);
    runOrThrow(deps, "schtasks.exe", ["/Run", "/TN", WINDOWS_TASK_NAME]);
  }
  return { manager, definitionPath, action: "restarted" };
}

export function uninstallPersistentService(
  overrides: ServiceManagerDependencies = {},
): PersistentServiceAction {
  const { deps, manager } = assertSupported(overrides);
  const definitionPath = serviceDefinitionPath(manager, deps);
  if (manager === "systemd-user") {
    runOrThrow(deps, "systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT_NAME], [1, 5]);
    removeDefinition(definitionPath as string);
    runOrThrow(deps, "systemctl", ["--user", "daemon-reload"]);
  } else if (manager === "launchd-user") {
    runOrThrow(deps, "launchctl", ["bootout", launchdTarget(deps)], [3, 36, 78]);
    removeDefinition(definitionPath as string);
  } else {
    runOrThrow(deps, "schtasks.exe", ["/End", "/TN", WINDOWS_TASK_NAME], [1, 2]);
    runOrThrow(deps, "schtasks.exe", ["/Delete", "/TN", WINDOWS_TASK_NAME, "/F"], [1, 2]);
  }
  return { manager, definitionPath, action: "uninstalled" };
}

export function readServiceDefinition(path: string): string | null {
  if (!existsSync(path)) return null;
  return readFileSync(path, "utf8");
}
