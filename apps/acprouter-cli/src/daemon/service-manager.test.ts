import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  installPersistentService,
  LAUNCHD_LABEL,
  type PersistentServiceSpec,
  readPersistentServiceStatus,
  renderServiceDefinition,
  restartPersistentService,
  type ServiceCommandResult,
  type ServiceManagerDependencies,
  SYSTEMD_UNIT_NAME,
  startPersistentService,
  stopPersistentService,
  uninstallPersistentService,
  WINDOWS_TASK_NAME,
} from "./service-manager";

describe("native persistent service manager", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function fixture(): { spec: PersistentServiceSpec; userHome: string } {
    const userHome = mkdtempSync(join(tmpdir(), "acprouter-service-home-"));
    roots.push(userHome);
    const home = join(userHome, ".acprouter");
    return {
      userHome,
      spec: {
        home,
        workingDirectory: join(userHome, "work dir"),
        executable: "/usr/bin/node",
        cliEntry: join(userHome, "bin", "acprouter.mjs"),
        logPath: join(home, "bridge.log"),
      },
    };
  }

  it("renders definitions that keep the same hidden bridge command", () => {
    const { spec } = fixture();
    const systemd = renderServiceDefinition("systemd-user", spec);
    expect(systemd).toContain(`ExecStart="/usr/bin/node" "${spec.cliEntry}" __run-bridge`);
    expect(systemd).toContain("Restart=always");
    expect(systemd).toContain("WantedBy=default.target");

    const launchd = renderServiceDefinition("launchd-user", spec);
    expect(launchd).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(launchd).toContain("<key>RunAtLoad</key>");
    expect(launchd).toContain("<key>KeepAlive</key>");
    expect(launchd).toContain(`<string>${spec.cliEntry}</string>`);

    const task = renderServiceDefinition("scheduled-task", spec);
    expect(task).toContain("/usr/bin/node");
    expect(task).toContain("__run-bridge");
    expect(task).not.toContain("bridgeCredential");
  });

  it("installs, inspects, restarts, stops and uninstalls a systemd user service", () => {
    const { spec, userHome } = fixture();
    const calls: string[] = [];
    const runCommand = (command: string, args: string[]): ServiceCommandResult => {
      calls.push([command, ...args].join(" "));
      if (args[1] === "is-enabled") return { status: 0, stdout: "enabled\n", stderr: "" };
      if (args[1] === "is-active") return { status: 0, stdout: "active\n", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const deps: ServiceManagerDependencies = {
      platform: "linux",
      // Do not inherit the runner's XDG_CONFIG_HOME. The test must keep its
      // generated unit inside the temporary userHome or it can start a real
      // acprouter.service that races the daemon integration tests.
      env: {},
      userHome,
      runCommand,
    };

    const installed = installPersistentService(spec, deps);
    expect(installed.manager).toBe("systemd-user");
    expect(installed.definitionPath).toBe(
      join(userHome, ".config", "systemd", "user", SYSTEMD_UNIT_NAME),
    );
    expect(existsSync(installed.definitionPath as string)).toBe(true);
    expect(readFileSync(installed.definitionPath as string, "utf8")).toContain(spec.home);

    expect(readPersistentServiceStatus(deps)).toMatchObject({
      manager: "systemd-user",
      installed: true,
      enabled: true,
      running: true,
    });
    expect(startPersistentService(deps).action).toBe("started");
    expect(stopPersistentService(deps).action).toBe("stopped");
    expect(restartPersistentService(deps).action).toBe("restarted");
    expect(uninstallPersistentService(deps).action).toBe("uninstalled");
    expect(existsSync(installed.definitionPath as string)).toBe(false);
    expect(calls.some((call) => call.includes("enable acprouter.service"))).toBe(true);
    expect(calls.some((call) => call.includes("disable --now acprouter.service"))).toBe(true);
  });

  it("uses the current-user task identity on Windows", () => {
    const { spec, userHome } = fixture();
    const commands: string[] = [];
    const runCommand = (command: string, args: string[]): ServiceCommandResult => {
      commands.push([command, ...args].join(" "));
      return {
        status: 0,
        stdout: args[0] === "/Query" ? '"ACP Router Bridge","Ready"\n' : "",
        stderr: "",
      };
    };
    const deps: ServiceManagerDependencies = { platform: "win32", userHome, runCommand };
    expect(readPersistentServiceStatus(deps)).toMatchObject({
      manager: "scheduled-task",
      installed: true,
    });
    expect(installPersistentService(spec, deps).manager).toBe("scheduled-task");
    expect(commands.join("\n")).toContain(`/TN ${WINDOWS_TASK_NAME}`);
  });
});
