import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts/desktopBootstrap";
import * as NodeSqlite from "node:sqlite";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as CliError from "effect/cli/CliError";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { restoreMarkerPath, serviceLauncherLockPath } from "../serviceLauncher.ts";
import * as BootService from "./bootService.ts";
import { pinnedRuntimePaths } from "./pinnedRuntime.ts";
import { runServicePreflight } from "./servicePreflight.ts";
import { RESTORE_OOMD_WATCH_SCRIPT } from "./userManagerOom.ts";
import {
  decodeServiceUnit,
  disabledServiceTask,
  parseServiceState,
  serviceTaskIsDisabled,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_RESTART_PENDING_FILE,
  serviceStateHasPendingUpdate,
} from "./serviceProtocol.ts";
import { serviceUnitLogPathOf } from "./serviceProtocol.ts";

const SCHTASKS = "D:\\WinNT\\System32\\schtasks.exe";
const TASKKILL = "D:\\WinNT\\System32\\taskkill.exe";
const POWERSHELL = "D:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

const windowsTaskOptions = {
  userId: "PC\\theo",
  homeDir: "C:\\Users\\theo",
  conhostPath: "C:\\Windows\\System32\\conhost.exe",
};

it("reads the served T3 home and log back out of a rendered unit, plist, or task", () => {
  const plan = (baseDir: string) => ({
    program: [`${baseDir}/runtime/versions/1.2.3/t3`, "__service-launcher"],
    baseDir,
    logPath: `${baseDir}/userdata/logs/boot-service.log`,
    unitPath: "/home/theo/.config/systemd/user/s2code-v2.service",
  });

  expect(
    BootService.bootServiceBaseDirOf(BootService.renderBootServiceUnit(plan("/home/theo/.t3"))),
  ).toBe("/home/theo/.t3");
  expect(
    BootService.bootServiceBaseDirOf(
      BootService.renderBootServiceUnit(plan("/home/theo/T3 Data/100%")),
    ),
  ).toBe("/home/theo/T3 Data/100%");
  expect(
    serviceUnitLogPathOf(BootService.renderBootServiceUnit(plan("/home/theo/T3 Data/100%"))),
  ).toBe("/home/theo/T3 Data/100%/userdata/logs/boot-service.log");
  expect(
    serviceUnitLogPathOf(
      BootService.renderBootServicePlist(plan("/Users/theo/a&b"), {
        homeDir: "/Users/theo",
        environmentPath: "/usr/bin",
      }),
    ),
  ).toBe("/Users/theo/a&b/userdata/logs/boot-service.log");
  expect(
    BootService.bootServiceBaseDirOf(
      BootService.renderBootServicePlist(plan("/Users/theo/a&b"), {
        homeDir: "/Users/theo",
        environmentPath: "/usr/bin",
      }),
    ),
  ).toBe("/Users/theo/a&b");
  expect(
    BootService.bootServiceBaseDirOf(
      BootService.renderBootServiceTask(plan("C:\\Users\\theo\\T3 a&b\\"), windowsTaskOptions),
    ),
  ).toBe("C:\\Users\\theo\\T3 a&b\\");
  expect(BootService.bootServiceBaseDirOf("[Service]\nExecStart=/x\n")).toBeUndefined();
});

it("protects the server unit from agents under CPU and memory pressure", () => {
  const unit = BootService.renderBootServiceUnit({
    program: ["/home/theo/.t3/runtime/versions/1.2.3/t3", "__service-launcher"],
    baseDir: "/home/theo/.t3",
    logPath: "/home/theo/.t3/userdata/logs/boot-service.log",
    unitPath: "/home/theo/.config/systemd/user/s2code-v2.service",
  });
  const service = unit.slice(unit.indexOf("[Service]"), unit.indexOf("[Install]"));
  for (const line of [
    "CPUWeight=1000",
    "IOWeight=1000",
    "MemoryLow=1536M",
    "OOMScoreAdjust=100",
    "OOMPolicy=continue",
  ]) {
    expect(service.split("\n")).toContain(line);
  }
});

it.each([
  ["a unit", "/home/theo/T3 Data/100%$x", BootService.renderBootServiceUnit],
  [
    "a plist",
    "/Users/theo/a&b <c>",
    (plan: BootService.BootServicePlan) =>
      BootService.renderBootServicePlist(plan, { homeDir: "/Users/theo", environmentPath: "" }),
  ],
  [
    "a task",
    "C:\\Users\\theo\\T3 a&b <c>",
    (plan: BootService.BootServicePlan) =>
      BootService.renderBootServiceTask(plan, windowsTaskOptions),
  ],
] as const)("reads the launcher back out of %s", (_, baseDir, render) => {
  const program = `${baseDir}/runtime/versions/1.2.3/t3`;
  expect(
    BootService.bootServiceProgramOf(
      render({ program: [program, "__service-launcher"], baseDir, logPath: "/log", unitPath: "" }),
    ),
  ).toBe(program);
});

it("prefers the canonical service home over either legacy spelling", () => {
  expect(
    BootService.bootServiceBaseDirOf(
      "Environment=T3CODE_HOME=/upstream\nEnvironment=SHUV2CODE_HOME=/legacy\nEnvironment=S2CODE_HOME=/canonical\n",
    ),
  ).toBe("/canonical");
  expect(
    BootService.bootServiceBaseDirOf(
      "<key>SHUV2CODE_HOME</key><string>/legacy</string><key>S2CODE_HOME</key><string>/canonical</string>",
    ),
  ).toBe("/canonical");
  expect(
    BootService.bootServiceBaseDirOf(
      'Environment=S2CODE_HOME=""\nEnvironment=SHUV2CODE_HOME=/legacy\n',
    ),
  ).toBe("/legacy");
});

it.each(["nightly", "preview"])(
  "renders the %s service ownership into both manager configurations",
  (channel) => {
    const baseDir = `/home/theo/.s2code-v2-${channel}`;
    const plan = {
      program: [`${baseDir}/runtime/versions/1.2.3/t3`, "__service-launcher"],
      baseDir,
      logPath: `${baseDir}/userdata/logs/boot-service.log`,
      unitPath: `/home/theo/.config/systemd/user/s2code-v2-${channel}.service`,
      version: `1.2.3-${channel}.20261014.1`,
    };
    const unit = BootService.renderBootServiceUnit(plan);
    expect(unit).toContain(`T3_BOOT_SERVICE_UNIT=s2code-v2-${channel}.service`);
    expect(unit).toContain(`S2CODE_HOME=/home/theo/.s2code-v2-${channel}`);
    const plist = BootService.renderBootServicePlist(plan, {
      homeDir: "/home/theo",
      environmentPath: "/usr/bin",
    });
    expect(plist).toContain(`<string>dev.shuv.s2code.v2.${channel}.service</string>`);
    expect(plist).toContain(`<string>dev.shuv.s2code.v2.${channel}.service.plist</string>`);
  },
);

// systemd rejects a unit whose executable has a control character, quote or backslash, even quoted.
it.each([
  ["a double quote", '/home/theo/T3 "Data"'],
  ["a single quote", "/home/theo/Theo's T3"],
  ["a backslash", "/home/theo/T3\\Data"],
  ["a newline", "/home/theo/T3\nData"],
])("renders a loadable unit, or refuses, for a T3 home with %s", (_, baseDir) => {
  let unit: string;
  try {
    unit = BootService.renderBootServiceUnit({
      program: [`${baseDir}/runtime/versions/1.2.3/t3`, "__service-launcher"],
      baseDir,
      logPath: `${baseDir}/userdata/logs/boot-service.log`,
      unitPath: "/home/theo/.config/systemd/user/s2code-v2.service",
    });
  } catch {
    return;
  }
  for (const line of unit.split("\n")) {
    expect(line === "" || line.startsWith("[") || line.includes("=")).toBe(true);
  }
  const execStart = unit.split("\n").find((line) => line.startsWith("ExecStart="));
  const executable = execStart
    ?.slice("ExecStart=".length)
    .match(/^"((?:\\.|[^"\\])*)"|^(\S+)/)
    ?.slice(1)
    .find((group) => group !== undefined)
    ?.replace(/\\(.)/g, "$1");
  expect(executable).toBeDefined();
  const unsafe = [...(executable ?? "")].filter(
    (char) => char.charCodeAt(0) < 0x20 || `"'\\`.includes(char),
  );
  expect(unsafe).toEqual([]);
});

const macInstallerPath =
  "/opt/homebrew/bin:/Users/theo/.npm-global/bin:/Users/theo/.nvm/versions/node/v22.16.0/bin:/usr/bin:/bin";

const makeHarness = Effect.fn("test.make_boot_service_harness")(function* (
  platform: NodeJS.Platform = "linux",
  installerPath = macInstallerPath,
  xdgConfigHome?: string,
  managerXdgConfigHome = xdgConfigHome,
  installerPwd?: string,
  installBinDir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boot-service-test-" });
  const managerUnitDir = path.join(
    managerXdgConfigHome !== undefined && path.isAbsolute(managerXdgConfigHome)
      ? managerXdgConfigHome
      : path.join(home, ".config"),
    "systemd",
    "user",
  );
  const baseDir = path.join(home, ".s2code-v2");
  const statePath = path.join(baseDir, "runtime", "service-state.json");
  const runtime = pinnedRuntimePaths(path, baseDir, "1.2.3", platform);
  yield* fs.makeDirectory(path.dirname(runtime.entryPath), { recursive: true });
  yield* fs.writeFileString(runtime.entryPath, "#!/bin/sh\n", { mode: 0o755 });
  yield* fs.writeFileString(runtime.sentinelPath, "1.2.3\n");
  yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "s2code\n");
  yield* fs.writeFileString(path.join(runtime.versionDir, ".install-product"), "s2code\n");

  const markersAtStop: boolean[] = [];
  const markersAtPreparation: boolean[] = [];
  const commands: string[] = [];
  const invocations: ProcessRunner.ProcessRunInput[] = [];
  const timeouts = new Map<string, unknown>();
  const control: {
    failCommand: string | undefined;
    interruptCommand?: string;
    stateAfterStop?: string;
    /** `undefined` makes `loginctl show-user` fail, as when logind does not know the user. */
    linger: string | undefined;
    managerReachable: boolean;
    busNeedsRuntimeDir?: boolean;
    lingerStartsManager: boolean;
    enabled: boolean;
    active: boolean;
    launchdLabel: string;
    /** systemd refuses starts until `reset-failed`, as after `StartLimitBurst` trips. */
    startLimitHit: boolean;
    /** A Windows launcher: it holds its lock until its task ends. */
    launcher?: { readonly close: () => void };
    /** Task Scheduler's own copy of the task. */
    task?: { xml: string; enabled: boolean };
    /** A task whose record is damaged reads as missing, yet fails `/Create /F` until `/Delete`. */
    taskUnloadable?: boolean;
    /** What Win32_Process lists for the launcher query. */
    processes?: ReadonlyArray<object>;
  } = {
    failCommand: undefined,
    linger: "yes",
    managerReachable: true,
    lingerStartsManager: true,
    enabled: true,
    active: true,
    launchdLabel: BootService.BOOT_SERVICE_LAUNCHD_LABEL,
    startLimitHit: false,
  };
  const runner = ProcessRunner.ProcessRunner.of({
    run: Effect.fn("test.run_boot_service_command")(function* (
      input: ProcessRunner.ProcessRunInput,
    ) {
      const command = `${input.command} ${input.args.join(" ")}`;
      commands.push(command);
      const marker = path.join(baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
      if (
        command === "systemctl --user stop s2code-v2.service" ||
        command === "systemctl --user disable --now s2code-v2.service" ||
        command === "systemctl --user restart --no-block s2code-v2.service" ||
        command.startsWith("launchctl bootout --wait ") ||
        (input.command === SCHTASKS && input.args[0] === "/End")
      ) {
        markersAtStop.push(yield* fs.exists(marker));
      }
      if (
        command === "systemctl --user daemon-reload" ||
        (input.command === SCHTASKS && input.args[0] === "/Create")
      ) {
        markersAtPreparation.push(yield* fs.exists(marker));
      }
      if (command === control.interruptCommand) return yield* Effect.interrupt;
      invocations.push(input);
      timeouts.set(command, input.timeout);
      if (command === "systemctl --user reset-failed s2code-v2.service")
        control.startLimitHit = false;
      const refusedStart = control.startLimitHit && command.startsWith("systemctl --user restart ");
      // `--no-block` only queues the job, so systemd reports success even when it refuses it.
      const failed =
        command === control.failCommand ||
        (refusedStart && command === "systemctl --user restart s2code-v2.service") ||
        (control.taskUnloadable === true &&
          input.command === SCHTASKS &&
          input.args[0] === "/Create");
      if (!failed && command.startsWith("loginctl enable-linger --no-ask-password ")) {
        control.linger = "yes";
        control.managerReachable ||= control.lingerStartsManager;
      }
      if (
        !failed &&
        (command === "systemctl --user enable s2code-v2.service" ||
          command.startsWith("launchctl enable "))
      ) {
        control.enabled = true;
      }
      const taskMissing =
        input.command === SCHTASKS &&
        input.args[0] !== "/Create" &&
        control.task === undefined &&
        !(input.args[0] === "/Delete" && control.taskUnloadable === true);
      if (input.command === SCHTASKS && !failed) {
        if (input.args[0] === "/Create") {
          const xml = decodeServiceUnit(yield* fs.readFile(input.args[2] ?? ""));
          control.task = { xml, enabled: !serviceTaskIsDisabled(xml) };
        }
        if (control.task !== undefined && input.args[0] === "/Change") {
          control.task.enabled = input.args.includes("/ENABLE");
        }
        if (input.args[0] === "/Delete") {
          delete control.task;
          control.taskUnloadable = false;
        }
        // Ending a task that is not registered does not reach a launcher it started.
        if (input.args[0] === "/End" && !taskMissing) control.launcher?.close();
      }
      if (command === `${TASKKILL} /PID 4242 /F`) control.launcher?.close();
      if (
        !failed &&
        (command.startsWith("systemctl --user restart ") ||
          command.startsWith("launchctl bootstrap "))
      ) {
        control.active = true;
      }
      // The manager loads units only from its own unit directory.
      const unitOutsideManager =
        command === "systemctl --user enable s2code-v2.service" &&
        !(yield* fs.exists(path.join(managerUnitDir, "s2code-v2.service")));
      // A timed-out stop may still stop the service.
      if (
        command === "systemctl --user stop s2code-v2.service" ||
        command.startsWith("launchctl bootout --wait ")
      ) {
        control.active = false;
      }
      if (
        control.stateAfterStop !== undefined &&
        (command === "systemctl --user stop s2code-v2.service" ||
          command.startsWith("launchctl bootout --wait "))
      ) {
        yield* fs.writeFileString(statePath, control.stateAfterStop);
      }
      return {
        stdout:
          input.command === POWERSHELL
            ? JSON.stringify(control.processes ?? [])
            : input.command === "busctl"
              ? JSON.stringify({
                  type: "as",
                  data: [
                    "/usr/lib/systemd/user",
                    `${managerUnitDir}.control`,
                    "/run/user/501/systemd/transient",
                    managerUnitDir,
                    "/etc/systemd/user",
                  ],
                })
              : input.args[0] === "__service-preflight"
                ? JSON.stringify(
                    runServicePreflight({
                      version: /versions[\\/]([^\\/]+)[\\/]/.exec(input.command)?.[1] ?? "1.2.3",
                      databasePath: input.args[2]!,
                      launcherProtocol: Number(input.args[4]),
                    }),
                  )
                : input.command === SCHTASKS && input.args.includes("/XML")
                  ? control.task?.enabled === false
                    ? disabledServiceTask(control.task.xml)
                    : (control.task?.xml ?? "")
                  : input.command === "loginctl" && input.args[0] === "show-user"
                    ? `${control.linger ?? ""}\n`
                    : input.command === "launchctl" && input.args[0] === "print-disabled"
                      ? `disabled services = {\n\t"${control.launchdLabel}" => ${control.enabled ? "enabled" : "disabled"}\n}\n`
                      : input.args[1] === "is-enabled"
                        ? control.enabled
                          ? "enabled\n"
                          : "disabled\n"
                        : "",
        stderr: "",
        code: ChildProcessSpawner.ExitCode(
          taskMissing && input.args.includes("/HRESULT")
            ? 0x80070002
            : failed ||
                taskMissing ||
                unitOutsideManager ||
                ((command === "systemctl --user show-environment" || input.command === "busctl") &&
                  !control.managerReachable) ||
                (control.busNeedsRuntimeDir &&
                  (input.command === "busctl" || command === "systemctl --user show-environment") &&
                  input.env?.XDG_RUNTIME_DIR === undefined) ||
                (input.command === "loginctl" &&
                  input.args[0] === "show-user" &&
                  control.linger === undefined) ||
                (input.args[1] === "is-active" && !control.active) ||
                (input.command === "launchctl" &&
                  input.args[0] === "print" &&
                  control.active &&
                  input.args[1] !== `gui/501/${control.launchdLabel}`) ||
                (input.args[1] === "is-enabled" && !control.enabled)
              ? 1
              : input.command === "launchctl" && input.args[0] === "print" && !control.active
                ? 113
                : 0,
        ),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      };
    }, Effect.orDie),
  });
  const makeService = (
    environmentPath: string | undefined = installerPath,
    cliVersion = "1.2.3",
    serviceBaseDir = baseDir,
    insideService = false,
    hostExecPath = "/usr/bin/t3",
    underSudo = false,
    serviceInstallBinDir: string | null | undefined = installBinDir,
  ) =>
    Effect.gen(function* () {
      const paths = pinnedRuntimePaths(path, serviceBaseDir, cliVersion, platform);
      yield* fs.makeDirectory(path.dirname(paths.entryPath), { recursive: true });
      yield* fs.writeFileString(paths.entryPath, "#!/bin/sh\n", { mode: 0o755 });
      yield* fs.writeFileString(paths.sentinelPath, `${cliVersion}\n`);
      yield* fs.writeFileString(path.join(paths.versionDir, ".install-product"), "s2code\n");
      return yield* BootService.make({
        baseDir: serviceBaseDir,
        logsDir: path.join(serviceBaseDir, "userdata", "logs"),
        cliVersion,
        host: { execPath: hostExecPath },
      });
    }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, platform),
          Layer.succeed(HostProcess.UserId, underSudo ? 0 : 501),
          Layer.succeed(HostProcess.ExecutablePath, hostExecPath),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("no release download expected")),
          ),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                HOME: home,
                ...(serviceInstallBinDir == null
                  ? {}
                  : { S2CODE_INSTALL_BIN_DIR: serviceInstallBinDir }),
                ...(xdgConfigHome === undefined ? {} : { XDG_CONFIG_HOME: xdgConfigHome }),
                USERPROFILE: home,
                LOCALAPPDATA: path.join(home, "AppData", "Local"),
                USERDOMAIN: "PC",
                windir: "D:\\WinNT",
                USERNAME: "theo",
                ...(installerPwd === undefined ? {} : { PWD: installerPwd }),
                ...(environmentPath === undefined || environmentPath === ""
                  ? {}
                  : { PATH: environmentPath }),
                ...(insideService
                  ? {
                      T3_BOOT_SERVICE_UNIT:
                        platform === "win32"
                          ? "s2code-v2-task.xml"
                          : platform === "darwin"
                            ? BootService.BOOT_SERVICE_PLIST_FILE
                            : "s2code-v2.service",
                    }
                  : {}),
                ...(underSudo ? { SUDO_USER: "julius" } : {}),
              },
            }),
          ),
        ),
      ),
    );
  const service = yield* makeService();
  return {
    service,
    makeService,
    fs,
    home,
    baseDir,
    statePath,
    commands,
    invocations,
    timeouts,
    markersAtStop,
    markersAtPreparation,
    control,
    runtime,
  };
});

it.layer(NodeServices.layer)("boot service install", (it) => {
  it.effect.each(["linux", "darwin"] as const)(
    "repairs and removes the existing legacy unit without creating a second service on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, makeService, fs, commands } = yield* makeHarness(platform);
        const plan = yield* service.install();
        const legacyUnitPath = plan.unitPath.replace(/s2code(?=[^/\\]+$)/, "shuv2code");
        const legacyUnit = (yield* fs.readFileString(plan.unitPath))
          .replaceAll("s2code-v2.service", "shuv2code-v2.service")
          .replaceAll("dev.shuv.s2code.v2.service", "dev.shuv.shuv2code.v2.service")
          .replaceAll("S2CODE_HOME", "SHUV2CODE_HOME");
        yield* fs.writeFileString(legacyUnitPath, legacyUnit);
        yield* fs.remove(plan.unitPath);
        commands.length = 0;
        const upgraded = yield* makeService();
        expect((yield* upgraded.status).unitPath).toBe(legacyUnitPath);
        expect((yield* upgraded.install()).unitPath).toBe(legacyUnitPath);
        expect(yield* fs.exists(plan.unitPath)).toBe(false);
        expect(yield* fs.readFileString(legacyUnitPath)).toContain("S2CODE_HOME");
        expect(commands.some((command) => command.includes("shuv2code"))).toBe(true);
        expect(yield* upgraded.uninstall).toBe(true);
        expect(yield* fs.exists(legacyUnitPath)).toBe(false);
      }),
  );

  it.effect("checks and restores a loaded legacy macOS launch agent by its own label", () =>
    Effect.gen(function* () {
      const { service, makeService, fs, commands, control } = yield* makeHarness("darwin");
      const plan = yield* service.install();
      const label = "dev.shuv.shuv2code.v2.service";
      const legacyUnitPath = plan.unitPath.replace(BootService.BOOT_SERVICE_LAUNCHD_LABEL, label);
      const unit = yield* fs.readFileString(plan.unitPath);
      yield* fs.writeFileString(
        legacyUnitPath,
        unit.replaceAll(BootService.BOOT_SERVICE_LAUNCHD_LABEL, label),
      );
      yield* fs.remove(plan.unitPath);
      control.launchdLabel = label;
      control.enabled = false;
      const upgraded = yield* makeService();

      expect(yield* upgraded.status).toMatchObject({
        unitPath: legacyUnitPath,
        problems: ["service-disabled"],
      });
      commands.length = 0;
      yield* upgraded.withStopped(Effect.sync(() => expect(control.active).toBe(false)));

      expect(commands.filter((command) => command.startsWith("launchctl "))).toEqual([
        `launchctl print gui/501/${label}`,
        `launchctl bootout --wait gui/501/${label}`,
        `launchctl bootstrap gui/501 ${legacyUnitPath}`,
      ]);
      expect(control.active).toBe(true);
      expect(control.enabled).toBe(false);
    }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "reports duplicate services on %s and removes both without deleting state",
    (platform) =>
      Effect.gen(function* () {
        const { service, makeService, fs, commands, statePath } = yield* makeHarness(platform);
        const plan = yield* service.install();
        const contents = yield* fs.readFileString(plan.unitPath);
        const legacyUnitPath = plan.unitPath.replace(/s2code(?=[^/\\]+$)/, "shuv2code");
        yield* fs.writeFileString(legacyUnitPath, contents);
        const duplicate = yield* makeService();
        const status = yield* duplicate.status;
        expect(status.unitPath).toBe(legacyUnitPath);
        expect(status.problems).toContain("duplicate-service");
        expect(status.current).toBe(false);
        commands.length = 0;
        const error = yield* duplicate.install().pipe(Effect.flip);
        expect(error._tag).toBe("BootServicePrerequisiteError");
        expect(error.message).toContain("service uninstall");
        yield* duplicate.restart.pipe(Effect.flip);
        yield* duplicate
          .withStopped(Effect.die("must not run with a duplicate service"))
          .pipe(Effect.flip);
        expect(commands).toEqual([]);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(contents);
        expect(yield* fs.readFileString(legacyUnitPath)).toBe(contents);
        const state = yield* fs.readFileString(statePath);
        expect(yield* duplicate.uninstall).toBe(true);
        expect(yield* fs.exists(plan.unitPath)).toBe(false);
        expect(yield* fs.exists(legacyUnitPath)).toBe(false);
        expect(yield* fs.readFileString(statePath)).toBe(state);
        const repaired = yield* makeService();
        expect((yield* repaired.install()).unitPath).toBe(plan.unitPath);
      }),
  );

  it.effect.each(["legacy", "canonical"] as const)(
    "leaves the %s unit for another home untouched",
    (foreign) =>
      Effect.gen(function* () {
        const { service, makeService, fs, commands } = yield* makeHarness();
        const plan = yield* service.install();
        const contents = yield* fs.readFileString(plan.unitPath);
        const legacyUnitPath = plan.unitPath.replace(/s2code(?=[^/\\]+$)/, "shuv2code");
        const foreignContents = contents.replaceAll(plan.baseDir, `${plan.baseDir}-other`);
        yield* fs.writeFileString(
          legacyUnitPath,
          foreign === "legacy" ? foreignContents : contents,
        );
        if (foreign === "canonical") yield* fs.writeFileString(plan.unitPath, foreignContents);
        const selected = yield* makeService();
        const ownedPath = foreign === "legacy" ? plan.unitPath : legacyUnitPath;
        const foreignPath = foreign === "legacy" ? legacyUnitPath : plan.unitPath;
        expect((yield* selected.status).unitPath).toBe(ownedPath);
        expect((yield* selected.install()).unitPath).toBe(ownedPath);
        commands.length = 0;
        expect(yield* selected.uninstall).toBe(true);
        expect(yield* fs.exists(ownedPath)).toBe(false);
        expect(yield* fs.readFileString(foreignPath)).toBe(foreignContents);
        expect(
          commands
            .filter((command) => command.includes("disable"))
            .every((command) => command.includes(ownedPath.split("/").at(-1)!)),
        ).toBe(true);
      }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "keeps channel service paths separate on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, makeService } = yield* makeHarness(platform);
        const stable = yield* service.status;
        for (const channel of ["nightly", "preview"]) {
          const channelService = yield* makeService(undefined, `1.2.3-${channel}.20261014.1`);
          const status = yield* channelService.status;
          expect(status.unitPath).not.toBe(stable.unitPath);
          expect(status.unitPath).toContain(
            platform === "linux"
              ? `s2code-v2-${channel}.service`
              : `dev.shuv.s2code.v2.${channel}.service.plist`,
          );
        }
      }),
  );
  it.effect(
    "marks immediate and deferred service restarts without blocking on a marker error",
    () =>
      Effect.gen(function* () {
        const { service, fs, baseDir, control, markersAtStop, makeService } = yield* makeHarness();
        const path = yield* Path.Path;
        const marker = path.join(baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
        yield* service.install();
        expect(markersAtStop).toEqual([]);
        expect(yield* fs.exists(marker)).toBe(false);

        const newer = yield* makeService(undefined, "1.2.4");
        yield* newer.install();
        expect(markersAtStop).toEqual([true]);
        expect(yield* fs.exists(marker)).toBe(false);

        const next = yield* makeService(undefined, "1.2.5");
        yield* next.install({ start: false });
        expect(markersAtStop).toEqual([true]);
        expect(yield* fs.exists(marker)).toBe(false);
        yield* next.restart;
        expect(markersAtStop).toEqual([true, true]);
        expect(yield* fs.exists(marker)).toBe(false);

        control.failCommand = "systemctl --user stop s2code-v2.service";
        const error = yield* next.restart.pipe(Effect.flip);
        expect(error._tag).toBe("BootServiceCommandError");
        expect(markersAtStop).toEqual([true, true, true]);
        expect(yield* fs.exists(marker)).toBe(false);

        control.failCommand = undefined;
        yield* fs.makeDirectory(marker);
        expect(yield* next.restart).toBe("restarted");
        expect((yield* fs.stat(marker)).type).toBe("Directory");
      }),
  );

  it.effect("refuses an incompatible runtime before stopping or replacing the service", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, statePath, markersAtStop } = yield* makeHarness();
      yield* service.install();
      const state = yield* fs.readFileString(statePath);
      const path = yield* Path.Path;
      const db = new NodeSqlite.DatabaseSync(path.join(baseDir, "userdata", "statev2.sqlite"));
      db.exec(
        "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT); INSERT INTO effect_sql_migrations VALUES (9999, 'FutureLayout')",
      );
      db.close();

      const failure = yield* Effect.flip(service.install({ allowDowngrade: true }));
      expect(failure.message).toContain("FutureLayout");
      expect(CliError.getUserMessage(failure)).toBe(failure.message);
      expect(markersAtStop).toEqual([]);
      expect(yield* fs.readFileString(statePath)).toBe(state);
    }),
  );

  it.effect(
    "fails before installing files or validating a runtime when lingering needs an administrator",
    () =>
      Effect.gen(function* () {
        const { service, fs, statePath, commands, control, runtime } = yield* makeHarness();
        const before = yield* service.status;
        control.linger = "no";
        control.failCommand = "loginctl enable-linger --no-ask-password 501";
        yield* fs.remove(runtime.sentinelPath);

        const error = yield* service.install().pipe(Effect.flip);

        expect(error).toMatchObject({
          _tag: "BootServicePrerequisiteError",
          problem: "linger-disabled",
        });
        expect(error.message).toContain('sudo loginctl enable-linger "$(id -un)"');
        expect(error.message).toContain("last login session ends");
        expect(CliError.getUserMessage(error)).toBe(error.message);
        expect(yield* fs.exists(before.unitPath)).toBe(false);
        expect(yield* fs.exists(statePath)).toBe(false);
        expect(commands.some((command) => command.includes("__service-preflight"))).toBe(false);
        expect(
          commands.some(
            (command) => command.includes("daemon-reload") || command.includes("restart"),
          ),
        ).toBe(false);
        expect(yield* fs.readFileString(before.logPath)).toContain("[linger-disabled]");
      }),
  );

  it.effect(
    "detects a partial install and preserves the running service when repair lacks permission",
    () =>
      Effect.gen(function* () {
        const { service, fs, statePath, commands, control } = yield* makeHarness();
        const plan = yield* service.install();
        const before = yield* fs.readFileString(statePath);
        const unit = yield* fs.readFileString(plan.unitPath);
        control.linger = "no";
        control.failCommand = "loginctl enable-linger --no-ask-password 501";

        expect(yield* service.status).toMatchObject({
          current: false,
          problems: ["linger-disabled"],
        });
        commands.length = 0;
        expect((yield* service.install().pipe(Effect.flip))._tag).toBe(
          "BootServicePrerequisiteError",
        );
        expect(yield* fs.readFileString(statePath)).toBe(before);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
        expect(commands).not.toContain("systemctl --user stop s2code-v2.service");
      }),
  );

  it.effect("enables lingering before installing and repairs stopped or disabled services", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness();
      control.linger = "no";
      yield* service.install();
      expect(control.linger).toBe("yes");
      expect(commands.indexOf("loginctl enable-linger --no-ask-password 501")).toBeLessThan(
        commands.indexOf("systemctl --user daemon-reload"),
      );

      control.enabled = false;
      control.active = false;
      expect(yield* service.status).toMatchObject({
        current: false,
        problems: ["service-disabled", "service-stopped"],
      });
      yield* service.install();
      expect((yield* service.status).current).toBe(true);
    }),
  );

  // regression: #29881
  it.effect(
    "enables lingering to bring up an unreachable user manager when logind does not know the user",
    () =>
      Effect.gen(function* () {
        const { service, commands, control } = yield* makeHarness();
        control.linger = undefined;
        control.managerReachable = false;

        yield* service.install();

        expect(commands).toContain("loginctl enable-linger --no-ask-password 501");
        expect((yield* service.status).current).toBe(true);
      }),
  );

  it.effect("does not reach a running root user manager under sudo", () =>
    Effect.gen(function* () {
      const { makeService, commands, control } = yield* makeHarness();
      control.busNeedsRuntimeDir = true;
      const service = yield* makeService(undefined, "1.2.3", undefined, false, undefined, true);

      expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
        _tag: "BootServicePrerequisiteError",
        problem: "user-manager-unavailable",
      });
      expect(commands).not.toContain("systemctl --user enable s2code-v2.service");
    }),
  );

  it.effect("does not enable lingering for root under sudo", () =>
    Effect.gen(function* () {
      const { makeService, commands, control } = yield* makeHarness();
      control.linger = undefined;
      control.managerReachable = false;
      const service = yield* makeService(undefined, "1.2.3", undefined, false, undefined, true);

      expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
        _tag: "BootServicePrerequisiteError",
        problem: "user-manager-unavailable",
      });
      expect(commands.filter((command) => command.includes("enable-linger"))).toEqual([]);
    }),
  );

  // regression: #29881
  it.effect("installs into the unit directory of the user manager that lingering starts", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const shellConfigHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-xdg-config-" });
      const { makeService, home, control } = yield* makeHarness(
        "linux",
        undefined,
        shellConfigHome,
        "",
      );
      control.linger = "no";
      control.managerReachable = false;
      const service = yield* makeService();

      const plan = yield* service.install();

      const unitPath = path.join(home, ".config", "systemd", "user", "s2code-v2.service");
      expect(plan.unitPath).toBe(unitPath);
      expect(yield* service.status).toMatchObject({ current: true, unitPath });
    }),
  );

  // regression: #29881
  it.effect.each([
    { manager: "starts after three probes", upAfterPauses: 3, pauses: 3 },
    { manager: "never starts", upAfterPauses: undefined, pauses: 10 },
  ])(
    "waits a bounded time for the user manager lingering starts when it $manager",
    ({ upAfterPauses, pauses }) =>
      Effect.gen(function* () {
        const { service, control } = yield* makeHarness();
        control.linger = "no";
        control.managerReachable = false;
        control.lingerStartsManager = false;
        const clock = yield* Clock.Clock;
        const waited: number[] = [];

        const result = yield* service.install().pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) =>
              Effect.sync(() => {
                if (waited.push(Duration.toMillis(duration)) === upAfterPauses) {
                  control.managerReachable = true;
                }
              }),
          }),
          Effect.result,
        );

        expect(waited).toEqual(Array.from({ length: pauses }, () => 500));
        if (upAfterPauses === undefined) {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "BootServicePrerequisiteError", problem: "user-manager-unavailable" },
          });
        } else {
          expect(result._tag).toBe("Success");
          expect((yield* service.status).current).toBe(true);
        }
      }),
  );

  it.effect(
    "reports failed prerequisite probes without installing: systemctl --user show-environment",
    () =>
      Effect.gen(function* () {
        const { service, fs, statePath, control } = yield* makeHarness();
        control.failCommand = "systemctl --user show-environment";
        expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
          _tag: "BootServicePrerequisiteError",
          problem: "user-manager-unavailable",
        });
        expect(yield* fs.exists(statePath)).toBe(false);
      }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "preserves the custom install bin directory in the installed service on %s",
    (platform) =>
      Effect.gen(function* () {
        const installBinDir = '/custom/T3\t& <100%>/"quoted"\\bin';
        const { service, makeService, fs } = yield* makeHarness(
          platform,
          "",
          undefined,
          undefined,
          undefined,
          installBinDir,
        );
        const plan = yield* service.install();
        const unit = yield* fs.readFileString(plan.unitPath);
        expect(unit).toContain(
          platform === "linux"
            ? 'Environment=S2CODE_INSTALL_BIN_DIR="/custom/T3\t& <100%%>/\\"quoted\\"\\\\bin"'
            : '<key>S2CODE_INSTALL_BIN_DIR</key>\n    <string>/custom/T3\t&amp; &lt;100%&gt;/"quoted"\\bin</string>',
        );
        expect((yield* service.status).current).toBe(true);

        const ordinaryCli = yield* makeService(
          "",
          "1.2.3",
          undefined,
          false,
          undefined,
          false,
          null,
        );
        expect((yield* ordinaryCli.status).current).toBe(true);
        expect((yield* ordinaryCli.install()).installBinDir).toBe(installBinDir);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);

        const updatedCli = yield* makeService(
          "",
          "1.2.4",
          undefined,
          false,
          undefined,
          false,
          null,
        );
        expect((yield* updatedCli.install({ start: false })).installBinDir).toBe(installBinDir);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit.replaceAll("1.2.3", "1.2.4"));

        const replacementCli = yield* makeService(
          "",
          "1.2.4",
          undefined,
          false,
          undefined,
          false,
          "/replacement/bin",
        );
        expect((yield* replacementCli.status).current).toBe(false);
        expect((yield* replacementCli.install()).installBinDir).toBe("/replacement/bin");
        const laterCli = yield* makeService("", "1.2.4", undefined, false, undefined, false, "");
        expect((yield* laterCli.status).current).toBe(true);
        expect((yield* laterCli.install()).installBinDir).toBe("/replacement/bin");
      }),
  );

  it.effect.each([
    "unset",
    "empty",
    "relative",
    "relocated",
    "shell-only",
    "manager-only",
    "manager-unavailable",
  ] as const)("installs, discovers, restarts, and uninstalls with $XDG_CONFIG_HOME %s", (setting) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const configRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-xdg-config-" });
      const xdgConfigHome = {
        unset: undefined,
        empty: "",
        relative: "relative-config",
        relocated: path.join(configRoot, "config root"),
        "shell-only": path.join(configRoot, "config root"),
        "manager-only": undefined,
        "manager-unavailable": path.join(configRoot, "config root"),
      }[setting];
      const managerXdgConfigHome =
        setting === "shell-only"
          ? ""
          : setting === "manager-only"
            ? path.join(configRoot, "config root")
            : undefined;
      const { service, makeService, home, statePath, timeouts, runtime, control } =
        yield* makeHarness("linux", undefined, xdgConfigHome, managerXdgConfigHome);
      const unitPath = path.join(
        setting === "relocated" || setting === "manager-only" || setting === "manager-unavailable"
          ? path.join(configRoot, "config root")
          : path.join(home, ".config"),
        "systemd",
        "user",
        "s2code-v2.service",
      );
      expect(yield* service.status).toMatchObject({ installed: false, unitPath });
      const plan = yield* service.install();
      expect(plan.unitPath).toBe(unitPath);
      if (setting === "manager-unavailable") {
        control.failCommand =
          "busctl --user --json=short get-property org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager UnitPath";
      }
      const discoveredService = yield* makeService();

      expect(plan.logPath).toBe(path.join(plan.baseDir, "userdata", "logs", "boot-service.log"));
      expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
      });
      expect(plan.program).toEqual([runtime.entryPath, "__service-launcher"]);
      expect(yield* fs.readFileString(plan.unitPath)).not.toContain("INSTALL_BIN_DIR");
      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `ExecStart=${runtime.entryPath} __service-launcher`,
      );
      expect(yield* service.status).toMatchObject({
        current: true,
        installedVersion: "1.2.3",
      });
      expect(yield* discoveredService.status).toMatchObject({
        installed: true,
        current: true,
        unitPath,
      });
      expect(yield* discoveredService.restart).toBe("restarted");
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
        update: {
          id: "u",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          dbPath: "/tmp/state.sqlite",
          status: "pending",
        },
      });
      yield* fs.writeFileString(statePath, pendingState);
      expect((yield* service.status).current).toBe(false);
      expect(yield* discoveredService.uninstall).toBe(true);
      expect(yield* fs.exists(unitPath)).toBe(false);
      expect((yield* discoveredService.status).installed).toBe(false);
      // A later `service install` reads it to keep this home's LAN default.
      expect(yield* fs.exists(statePath)).toBe(true);
      // systemd can take 90s to stop, exceeding the runner's 60s default.
      expect(timeouts.get("systemctl --user disable --now s2code-v2.service")).toEqual(
        Duration.seconds(120),
      );
    }),
  );

  it.effect("reports the installed version across launcher protocols on linux", () =>
    Effect.gen(function* () {
      const { service, fs, statePath } = yield* makeHarness();
      yield* service.install();

      for (const protocol of [SERVICE_LAUNCHER_PROTOCOL - 1, SERVICE_LAUNCHER_PROTOCOL + 1]) {
        yield* fs.writeFileString(
          statePath,
          `{"protocol":${protocol},"activeVersion":"1.2.4-nightly.1","update":{"status":"unknown"}}`,
        );
        expect(yield* service.status).toMatchObject({
          current: false,
          installedVersion: "1.2.4-nightly.1",
        });
        yield* service.install({ allowDowngrade: true });
        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.3",
        });
      }
    }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "installs an older CLI after the newer service was uninstalled on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, statePath } = yield* makeHarness(platform);
        yield* service.install();
        yield* fs.writeFileString(
          statePath,
          `{"protocol":${SERVICE_LAUNCHER_PROTOCOL},"activeVersion":"1.2.4"}`,
        );
        expect(yield* service.uninstall).toBe(true);
        expect((yield* service.status).installed).toBe(false);

        yield* service.install();

        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.3",
        });
      }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "installs again after the service was uninstalled during a pending update on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, statePath } = yield* makeHarness(platform);
        yield* service.install();
        yield* fs.writeFileString(
          statePath,
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.2.3",
            update: {
              id: "interrupted-update",
              fromVersion: "1.2.3",
              targetVersion: "1.2.4",
              dbPath: "/state.sqlite",
              status: "pending",
            },
          }),
        );
        expect(yield* service.uninstall).toBe(true);

        yield* service.install();

        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.3",
        });
        expect((yield* service.status).installed).toBe(true);
      }),
  );

  it.effect("keeps an interrupted rollback for the old launcher after uninstall on linux", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, statePath } = yield* makeHarness();
      const path = yield* Path.Path;
      yield* service.install();
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
        update: {
          id: "interrupted-rollback",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          dbPath: "/state.sqlite",
          status: "pending",
        },
      });
      yield* fs.writeFileString(statePath, pendingState);
      const marker = restoreMarkerPath(baseDir, "interrupted-rollback");
      yield* fs.makeDirectory(path.dirname(marker), { recursive: true });
      yield* fs.writeFileString(marker, "");
      expect(yield* service.uninstall).toBe(true);

      const error = yield* service.install().pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "BootServiceUpdatePendingError",
        recoveryCommand: expect.stringContaining("/runtime/versions/1.2.3/t3' __service-launcher"),
      });
      expect(CliError.getUserMessage(error)).toBe(error.message);
      expect(yield* fs.readFileString(statePath)).toBe(pendingState);
    }),
  );

  it.effect("preserves a newer version that finishes updating during stop on linux", () =>
    Effect.gen(function* () {
      const platform = "linux";
      const { service, fs, statePath, commands, control } = yield* makeHarness();
      const plan = yield* service.install();
      const unit = yield* fs.readFileString(plan.unitPath);
      control.stateAfterStop = `{"protocol":${SERVICE_LAUNCHER_PROTOCOL + 1},"activeVersion":"1.2.4"}`;
      commands.length = 0;

      const error = yield* service.install().pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "BootServiceDowngradeRefusedError",
        installedVersion: "1.2.4",
        targetVersion: "1.2.3",
      });
      expect(CliError.getUserMessage(error)).toBe(error.message);
      expect(yield* fs.readFileString(statePath)).toBe(control.stateAfterStop);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(
        commands.filter(
          (command) =>
            command.startsWith(platform === "linux" ? "systemctl " : "launchctl ") &&
            !command.includes("show-environment"),
        ),
      ).toEqual(
        platform === "linux"
          ? [
              "systemctl --user stop s2code-v2.service",
              "systemctl --user reset-failed s2code-v2.service",
              "systemctl --user restart s2code-v2.service",
            ]
          : [
              "launchctl bootout --wait gui/501/dev.shuv.s2code.v2.service",
              `launchctl bootstrap gui/501 ${plan.unitPath}`,
            ],
      );
    }),
  );

  it.effect(
    "install with start=false rewrites files, preserves service.env, and marks a restart pending on linux",
    () =>
      Effect.gen(function* () {
        const { service, fs, baseDir, statePath, commands, makeService } = yield* makeHarness();
        const path = yield* Path.Path;
        const envPath = path.join(baseDir, SERVICE_ENV_FILE);
        const envBytes = new TextEncoder().encode(
          '# user configuration\r\nT3CODE_TOKEN="literal $HOME # token"',
        );
        yield* fs.writeFile(envPath, envBytes);
        yield* service.install();
        expect(new Uint8Array(yield* fs.readFile(envPath))).toEqual(envBytes);
        yield* service.install();
        expect(new Uint8Array(yield* fs.readFile(envPath))).toEqual(envBytes);
        commands.length = 0;

        const newer = yield* makeService(undefined, "1.2.4");
        const plan = yield* newer.install({ start: false });
        expect(new Uint8Array(yield* fs.readFile(envPath))).toEqual(envBytes);

        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.4",
        });
        expect(yield* fs.readFileString(plan.unitPath)).toContain("versions/1.2.4/t3");
        expect(
          commands.filter(
            (command) => command.startsWith("systemctl ") && !command.includes("show-environment"),
          ),
        ).toEqual([]);
        const status = yield* newer.status;
        expect(status.current).toBe(false);
        expect(status.problems).toContain("restart-pending");

        commands.length = 0;
        expect(yield* newer.restart).toBe("restarted");
        expect((yield* newer.status).problems).not.toContain("restart-pending");
        expect((yield* newer.status).current).toBe(true);

        const latest = yield* makeService(undefined, "1.2.5");
        yield* latest.install({ start: true });
        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.5",
        });
        expect(yield* fs.readFileString(plan.unitPath)).toContain("versions/1.2.5/t3");
        expect((yield* latest.status).current).toBe(true);
        expect(
          yield* fs.exists(path.join(path.dirname(statePath), SERVICE_RESTART_PENDING_FILE)),
        ).toBe(false);
      }),
  );

  it.effect("pauses only this home's running service for maintenance, even when it fails", () =>
    Effect.gen(function* () {
      const { service, commands, control, makeService, markersAtStop } = yield* makeHarness();
      yield* service.install();
      const failure = yield* service
        .withStopped(Effect.failSync(() => (control.active ? "running" : "repair failed")))
        .pipe(Effect.flip);
      expect(failure).toBe("repair failed");
      expect(markersAtStop).toEqual([false]);
      expect(control.active).toBe(true);

      control.failCommand = "systemctl --user stop s2code-v2.service";
      let ran = false;
      const stopFailure = yield* service
        .withStopped(
          Effect.sync(() => {
            ran = true;
          }),
        )
        .pipe(Effect.flip);
      expect(stopFailure).toMatchObject({
        _tag: "BootServiceCommandError",
        step: "stopping the installed service",
      });
      expect(ran).toBe(false);
      expect(control.active).toBe(true);
      control.failCommand = undefined;

      control.active = false;
      commands.length = 0;
      yield* service.withStopped(Effect.sync(() => commands.push("repair")));
      expect(commands).toEqual([
        "systemctl --user is-enabled s2code-v2.service",
        "systemctl --user is-active s2code-v2.service",
        "systemctl --user stop s2code-v2.service",
        "repair",
        "systemctl --user reset-failed s2code-v2.service",
        "systemctl --user restart s2code-v2.service",
      ]);
      expect(control.active).toBe(true);
      control.enabled = false;
      yield* service.withStopped(Effect.void);
      expect(control).toMatchObject({ active: true, enabled: false });
      control.active = false;
      control.enabled = false;
      commands.length = 0;
      yield* service.withStopped(Effect.sync(() => commands.push("repair")));
      expect(commands).toContain("systemctl --user stop s2code-v2.service");
      expect(commands).not.toContain("systemctl --user restart s2code-v2.service");
      expect(control.active).toBe(false);
      control.enabled = true;
      control.active = true;

      const fs = yield* FileSystem.FileSystem;
      const otherHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-other-" });
      const other = yield* makeService(undefined, "1.2.3", otherHome);
      commands.length = 0;
      expect(yield* other.withStopped(Effect.sync(() => control.active))).toBe(true);
      expect(commands).toEqual([]);
    }),
  );

  it.effect("restart and install leave a service with another or missing home alone", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, commands, makeService } = yield* makeHarness();
      const plan = yield* service.install();
      const unit = yield* fs.readFileString(plan.unitPath);
      const path = yield* Path.Path;
      const otherHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-other-home-" });

      const other = yield* makeService(undefined, "1.2.3", path.join(otherHome, ".s2code-v2"));
      commands.length = 0;
      expect(yield* other.restart).toBe("skipped");
      const refused = yield* other.install().pipe(Effect.flip);
      expect(refused._tag).toBe("BootServiceOtherBaseDirError");
      // The CLI prints a user message without a stack trace.
      expect(CliError.getUserMessage(refused)).toBe(refused.message);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(commands).toEqual([]);
      expect((yield* other.status).otherBaseDir).toBe(baseDir);

      const quoted = yield* makeService(undefined, "1.2.3", path.join(otherHome, 'T3 "Data"'));
      commands.length = 0;
      const unloadable = yield* quoted.install().pipe(Effect.flip);
      expect(unloadable._tag).toBe("BootServiceBaseDirUnsupportedError");
      expect(CliError.getUserMessage(unloadable)).toBe(unloadable.message);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);

      const withoutHome = unit.replace(/^Environment=S2CODE_HOME=.*\n/m, "");
      yield* fs.writeFileString(plan.unitPath, withoutHome);
      const unknown = yield* makeService();
      commands.length = 0;
      expect(yield* unknown.restart).toBe("skipped");
      expect((yield* unknown.install().pipe(Effect.flip))._tag).toBe("BootServiceInstallError");
      expect(yield* fs.readFileString(plan.unitPath)).toBe(withoutHome);
      expect(commands).toEqual([]);
    }),
  );

  it.effect("treats a symlinked T3 home path as the same home", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, commands, makeService } = yield* makeHarness();
      yield* service.install();
      const path = yield* Path.Path;
      const linkDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-symlink-home-" });
      const aliasDir = path.join(linkDir, "a$$b");
      yield* fs.symlink(baseDir, aliasDir);

      const alias = yield* makeService(undefined, "1.2.3", aliasDir);
      expect(yield* alias.status).toMatchObject({ current: true });
      expect((yield* alias.status).otherBaseDir).toBeUndefined();
      expect(yield* alias.restart).toBe("restarted");
      commands.length = 0;
      yield* alias.withStopped(Effect.void);
      expect(commands).toContain("systemctl --user stop s2code-v2.service");
      expect((yield* alias.install()).baseDir).toBe(aliasDir);
      expect(yield* service.status).toMatchObject({ current: true });
      expect((yield* service.status).otherBaseDir).toBeUndefined();
    }),
  );

  it.effect("hands the whole install to systemd without changing the running service", () =>
    Effect.gen(function* () {
      const { fs, commands, invocations, control, makeService } = yield* makeHarness();
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-" });
      const baseDir = path.join(home, "T3 Data 100%", "${UNSET}", "$literal");
      yield* fs.makeDirectory(baseDir, { recursive: true });
      yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "s2code\n");
      const outside = yield* makeService(undefined, "1.2.3", baseDir);
      const plan = yield* outside.install();
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      const state = yield* fs.readFileString(statePath);
      const unit = yield* fs.readFileString(plan.unitPath);
      const inside = yield* makeService(undefined, "1.2.4", baseDir, true);
      commands.length = 0;
      invocations.length = 0;

      const result = yield* inside.install({ allowDowngrade: true });

      expect(yield* fs.readFileString(statePath)).toBe(state);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(commands).not.toContain("systemctl --user stop s2code-v2.service");
      expect(result).toMatchObject({ handedOff: true, logPath: plan.logPath });
      const handoffs = invocations.filter(({ command }) => command === "systemd-run");
      expect(handoffs).toHaveLength(1);
      expect(handoffs[0]?.args).toEqual([
        "--user",
        "--collect",
        "--quiet",
        `--property=StandardOutput=append:${plan.logPath}`,
        `--property=StandardError=append:${plan.logPath}`,
        "--setenv=T3_BOOT_SERVICE_UNIT=",
        pinnedRuntimePaths(path, baseDir, "1.2.4", "linux").entryPath,
        "service",
        "install",
        "--base-dir",
        path.join(home, "T3 Data 100%", "$${UNSET}", "$$literal"),
        "--allow-downgrade",
      ]);

      const handoff = handoffs[0]!;
      control.failCommand = `${handoff.command} ${handoff.args.join(" ")}`;
      const error = yield* inside.install({ allowDowngrade: true }).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "BootServiceCommandError", exitCode: 1 });
      expect(yield* fs.readFileString(statePath)).toBe(state);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(control.active).toBe(true);
      expect(commands).not.toContain("systemctl --user stop s2code-v2.service");
    }),
  );

  it.effect("hands an in-service install and restart to launchd on macOS", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, statePath, commands, invocations, control, makeService } =
        yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const plan = yield* service.install();
      const state = yield* fs.readFileString(statePath);
      const inside = yield* makeService(undefined, "1.2.4", undefined, true);
      const target = `gui/501/${BootService.BOOT_SERVICE_LAUNCHD_LABEL}`;
      const bootout = `launchctl bootout --wait ${target}`;
      const relayMarker = path.join(baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
      const readHandoff = Effect.gen(function* () {
        expect(commands).not.toContain(bootout);
        const plistPath = invocations.findLast(({ args }) => args[0] === "bootstrap")!.args[2]!;
        expect(plistPath).not.toBe(plan.unitPath);
        const plist = yield* fs.readFileString(plistPath);
        return Array.from(plist.matchAll(/<string>([^<]*)<\/string>/g), (match) => match[1]);
      });

      commands.length = 0;
      expect(yield* inside.install({ allowDowngrade: true })).toMatchObject({
        handedOff: true,
        logPath: plan.logPath,
      });
      expect(yield* fs.readFileString(statePath)).toBe(state);
      expect((yield* readHandoff).join(" ")).toContain(
        `${pinnedRuntimePaths(path, baseDir, "1.2.4", "darwin").entryPath} service install --base-dir ${baseDir} --allow-downgrade`,
      );

      // A probe that fails without saying "not loaded" must not stop the job from inside it.
      control.failCommand = `launchctl print ${target}`;
      commands.length = 0;
      expect(yield* inside.restart).toBe("queued");
      expect((yield* readHandoff).join(" ")).toContain(`${target} gui/501 ${plan.unitPath}`);
      expect(yield* fs.exists(relayMarker)).toBe(true);
      control.failCommand = undefined;

      // A shell that outlived the service still carries its marker; nothing is left to protect.
      control.active = false;
      commands.length = 0;
      expect(yield* inside.restart).toBe("restarted");
      expect(commands).toContain(bootout);
      expect(control.active).toBe(true);
    }),
  );

  it.effect(
    "queues an in-service restart without stopping the caller, even on handoff failure",
    () =>
      Effect.gen(function* () {
        const {
          service,
          fs,
          statePath,
          commands,
          control,
          makeService,
          markersAtStop,
          markersAtPreparation,
        } = yield* makeHarness();
        const plan = yield* service.install();
        const state = yield* fs.readFileString(statePath);
        const relayMarker = `${plan.baseDir}/runtime/${DESKTOP_UPDATE_RESTART_MARKER_FILE}`;
        const marker = `${plan.baseDir}/runtime/${SERVICE_RESTART_PENDING_FILE}`;
        yield* fs.writeFileString(marker, "1.2.3\n");
        const inside = yield* makeService(undefined, "1.2.3", undefined, true);
        commands.length = 0;
        control.failCommand = "systemctl --user daemon-reload";

        const error = yield* inside.restart.pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "BootServiceCommandError", exitCode: 1 });
        expect(commands).toEqual(["systemctl --user daemon-reload"]);
        expect(control.active).toBe(true);
        expect(yield* fs.exists(relayMarker)).toBe(false);
        expect(markersAtPreparation.at(-1)).toBe(false);
        expect(markersAtStop).toEqual([]);

        const queueCommand = "systemctl --user restart --no-block s2code-v2.service";
        control.failCommand = queueCommand;
        expect((yield* inside.restart.pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
        expect(markersAtStop).toEqual([true]);
        expect(yield* fs.exists(relayMarker)).toBe(false);

        control.failCommand = undefined;
        control.interruptCommand = queueCommand;
        const interrupted = yield* inside.restart.pipe(Effect.forkScoped);
        expect((yield* Fiber.await(interrupted))._tag).toBe("Failure");
        expect(markersAtStop).toEqual([true, true]);
        expect(yield* fs.exists(relayMarker)).toBe(false);
        delete control.interruptCommand;

        control.failCommand = undefined;
        commands.length = 0;
        const outcome = yield* inside.restart;
        expect(commands).toEqual([
          "systemctl --user daemon-reload",
          `/bin/sh -c ${RESTORE_OOMD_WATCH_SCRIPT}`,
          "systemctl --user enable s2code-v2.service",
          "systemctl --user reset-failed s2code-v2.service",
          "systemctl --user restart --no-block s2code-v2.service",
        ]);
        expect(outcome).toBe("queued");
        expect(markersAtStop).toEqual([true, true, true]);
        expect(markersAtPreparation).not.toContain(true);
        expect(yield* fs.exists(relayMarker)).toBe(true);
        expect(yield* fs.readFileString(statePath)).toBe(state);
        expect(yield* fs.readFileString(marker)).toBe("1.2.3\n");
      }),
  );

  // regression: #36319
  it.effect("starts a service whose systemd start limit tripped after repairing it", () =>
    Effect.gen(function* () {
      const { service, control, makeService } = yield* makeHarness();
      yield* service.install();
      control.active = false;
      control.startLimitHit = true;

      yield* service.install();
      expect(control.active).toBe(true);

      control.active = false;
      control.startLimitHit = true;
      const inside = yield* makeService(undefined, "1.2.3", undefined, true);
      expect(yield* inside.restart).toBe("queued");
      expect(control.active).toBe(true);
    }),
  );

  it.effect("restarts an installed service when repair fails", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness();
      yield* service.install();
      commands.length = 0;
      control.failCommand = "systemctl --user daemon-reload";

      const error = yield* service.install().pipe(Effect.flip);
      expect(error._tag).toBe("BootServiceCommandError");
      expect(
        commands.filter(
          (command) => command.startsWith("systemctl ") && !command.includes("show-environment"),
        ),
      ).toEqual([
        "systemctl --user stop s2code-v2.service",
        "systemctl --user daemon-reload",
        "systemctl --user reset-failed s2code-v2.service",
        "systemctl --user restart s2code-v2.service",
      ]);
    }),
  );

  it.effect("restarts without overwriting a pending remote update", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands } = yield* makeHarness();
      yield* service.install();
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL - 1,
        activeVersion: "1.2.3",
        update: {
          id: "remote-update",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          status: "pending",
        },
      });
      yield* fs.writeFileString(statePath, pendingState);
      for (const allowDowngrade of [false, true]) {
        commands.length = 0;

        expect((yield* service.install({ allowDowngrade }).pipe(Effect.flip))._tag).toBe(
          "BootServiceUpdatePendingError",
        );
        expect(serviceStateHasPendingUpdate(yield* fs.readFileString(statePath))).toBe(true);
        expect(
          commands.filter(
            (command) => command.startsWith("systemctl ") && !command.includes("show-environment"),
          ),
        ).toEqual([
          "systemctl --user stop s2code-v2.service",
          "systemctl --user reset-failed s2code-v2.service",
          "systemctl --user restart s2code-v2.service",
        ]);
      }
    }),
  );

  it.effect("keeps macOS service logs in Library when the T3 home is elsewhere", () =>
    Effect.gen(function* () {
      const { makeService, fs, home } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const volume = yield* fs.makeTempDirectoryScoped({ prefix: "t3-external-home-" });
      const baseDir = path.join(volume, "S2Code");
      const service = yield* makeService(undefined, "1.2.3", baseDir);
      yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "s2code\n");

      const plan = yield* service.install();
      const logDir = path.join(home, "Library", "Logs", "S2Code");
      const logPath = path.join(logDir, "boot-service.log");
      expect(plan.logPath).toBe(logPath);
      expect(yield* fs.exists(logDir)).toBe(true);
      const plist = yield* fs.readFileString(plan.unitPath);
      expect(plist).toContain(`<key>StandardOutPath</key>\n  <string>${logPath}</string>`);
      expect(plist).toContain(`<key>StandardErrorPath</key>\n  <string>${logPath}</string>`);
    }),
  );

  it.effect("repairs a macOS service whose logs are still in the T3 home", () =>
    Effect.gen(function* () {
      const { service, fs, home, baseDir } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const logPath = path.join(home, "Library", "Logs", "S2Code", "boot-service.log");
      const plan = yield* service.install();
      const plist = yield* fs.readFileString(plan.unitPath);
      const legacyLogPath = path.join(baseDir, "userdata", "logs", "boot-service.log");
      yield* fs.writeFileString(plan.unitPath, plist.replaceAll(logPath, legacyLogPath));

      expect(yield* service.status).toMatchObject({ current: false, logPath: legacyLogPath });
      yield* service.install();
      expect(yield* fs.readFileString(plan.unitPath)).toBe(plist);
      expect(yield* service.status).toMatchObject({ current: true, logPath });
    }),
  );

  it.effect("installs, reports current state, and uninstalls on macOS", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, statePath, commands, timeouts, markersAtStop, control } =
        yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const launcherDir = path.join(baseDir, "runtime", "launcher");
      const plan = yield* service.install();

      expect(
        plan.unitPath.endsWith(
          path.join("Library", "LaunchAgents", "dev.shuv.s2code.v2.service.plist"),
        ),
      ).toBe(true);
      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>${macInstallerPath}:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
      expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
      });
      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <string>${path.join(launcherDir, "t3")}</string>\n    <string>__service-launcher</string>`,
      );
      expect(yield* service.status).toMatchObject({
        current: true,
        installedVersion: "1.2.3",
        problems: [],
      });
      yield* fs.writeFileString(path.join(launcherDir, ".install-complete"), "1.2.2\n");
      expect((yield* service.status).current).toBe(false);
      yield* service.install();
      expect((yield* service.status).current).toBe(true);
      control.active = false;
      control.enabled = false;
      expect(yield* service.status).toMatchObject({
        current: false,
        problems: ["service-disabled", "service-stopped"],
      });
      const relayMarker = path.join(plan.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
      expect(yield* service.restart).toBe("restarted");
      expect(markersAtStop).toEqual([true, true]);
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect(yield* service.uninstall).toBe(true);
      expect(markersAtStop).toEqual([true, true, false]);
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect(yield* fs.exists(launcherDir)).toBe(false);
      expect((yield* service.status).installed).toBe(false);
      expect(commands.some((command) => command.startsWith("systemctl "))).toBe(false);
      // launchd can take 90s to bootout; the runner's 60s default could let bootstrap race it.
      expect(timeouts.get("launchctl bootout --wait gui/501/dev.shuv.s2code.v2.service")).toEqual(
        Duration.seconds(120),
      );
    }),
  );

  // regression: #17225 macOS privacy grants are keyed to the launch agent's program path
  it.effect("keeps the launch agent program at one path across version updates", () =>
    Effect.gen(function* () {
      const { service, makeService, fs } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const plan = yield* service.install();
      const program = BootService.bootServiceProgramOf(yield* fs.readFileString(plan.unitPath));
      const running = yield* fs.open(program ?? "", { flag: "r" });

      const newer = yield* makeService(undefined, "1.2.4");
      const newerEntry = path.join(plan.baseDir, "runtime", "versions", "1.2.4", "t3");
      yield* fs.writeFileString(newerEntry, "#!/bin/sh\n# 1.2.4\n");
      yield* newer.install();

      expect(BootService.bootServiceProgramOf(yield* fs.readFileString(plan.unitPath))).toBe(
        program,
      );
      expect(yield* fs.readFileString(program ?? "")).toBe("#!/bin/sh\n# 1.2.4\n");
      expect((yield* fs.stat(program ?? "")).mode & 0o111).toBe(0o111);
      // A running launcher keeps its own copy instead of being written into.
      const buffer = new Uint8Array(64);
      const read = yield* running.read(buffer);
      expect(new TextDecoder().decode(buffer.subarray(0, Number(read)))).toBe("#!/bin/sh\n");
      expect((yield* newer.status).current).toBe(true);
    }),
  );

  it.effect("installs, reports a stopped launcher, and uninstalls on Windows", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands, control, runtime } = yield* makeHarness("win32");
      const path = yield* Path.Path;
      const plan = yield* service.install();
      const task = decodeServiceUnit(yield* fs.readFile(plan.unitPath));

      expect(plan.unitPath).toBe(
        path.join(path.dirname(plan.baseDir), "AppData", "Local", "s2code", "s2code-v2-task.xml"),
      );
      expect(BootService.bootServiceProgramOf(task)).toBe(runtime.entryPath);
      expect(BootService.bootServiceBaseDirOf(task)).toBe(plan.baseDir);
      expect(task).toContain("<UserId>PC\\theo</UserId>");
      expect(task).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
      // schtasks decodes undeclared UTF-8 with the ANSI code page; UTF-16LE with a BOM is read as is.
      expect([...(yield* fs.readFile(plan.unitPath)).subarray(0, 2)]).toEqual([0xff, 0xfe]);
      expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
      });
      expect(commands.filter((command) => command.startsWith(`${SCHTASKS} `))).toEqual([
        `${SCHTASKS} /Create /XML ${plan.unitPath} /TN s2code-v2-PC-theo /F`,
        `${SCHTASKS} /Run /TN s2code-v2-PC-theo`,
      ]);
      // No launcher holds the lock here.
      expect(yield* service.status).toMatchObject({
        installed: true,
        current: false,
        problems: ["service-stopped"],
      });

      // A task that Task Scheduler refuses to delete stays installed, so a retry finds it.
      control.failCommand = `${SCHTASKS} /Delete /TN s2code-v2-PC-theo /F`;
      expect((yield* service.uninstall.pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
      expect((yield* service.status).installed).toBe(true);
      control.failCommand = undefined;

      commands.length = 0;
      expect(yield* service.uninstall).toBe(true);
      expect(commands).toEqual([
        `${SCHTASKS} /Change /TN s2code-v2-PC-theo /DISABLE`,
        `${SCHTASKS} /End /TN s2code-v2-PC-theo`,
        `${SCHTASKS} /Delete /TN s2code-v2-PC-theo /F`,
      ]);
      expect(control.task).toBeUndefined();
      expect((yield* service.status).installed).toBe(false);

      // One removed by hand leaves nothing to disable or delete.
      yield* service.install();
      delete control.task;
      expect(yield* service.uninstall).toBe(true);
    }),
  );

  it.effect("stops a Windows launcher by ending its task, and restarts one left disabled", () =>
    Effect.gen(function* () {
      const { service, commands, control, makeService } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const launcher = new NodeSqlite.DatabaseSync(serviceLauncherLockPath(plan.baseDir));
      launcher.exec("BEGIN EXCLUSIVE");
      control.launcher = launcher;

      // Task Scheduler runs its own copy of the task, so a deferred restart registers the new one.
      const newer = yield* makeService(undefined, "1.2.4");
      yield* newer.install({ start: false });
      const newerRuntime = pinnedRuntimePaths(yield* Path.Path, plan.baseDir, "1.2.4", "win32");
      expect(BootService.bootServiceProgramOf(control.task?.xml ?? "")).toBe(
        newerRuntime.entryPath,
      );
      expect(control.task?.enabled).toBe(true);

      // An interrupted stop disables the task and leaves its launcher running.
      yield* service.install({ start: false, allowDowngrade: true });
      control.task = { xml: control.task?.xml ?? "", enabled: false };
      yield* newer.install({ start: false });
      expect(control.task).toMatchObject({ enabled: false });
      expect(BootService.bootServiceProgramOf(control.task.xml)).toBe(newerRuntime.entryPath);
      expect((yield* service.status).problems).toEqual(["service-disabled", "restart-pending"]);

      commands.length = 0;
      yield* service.withStopped(Effect.sync(() => commands.push("repair")));
      expect(commands.filter((command) => !command.includes("/Query"))).toEqual([
        `${SCHTASKS} /Change /TN s2code-v2-PC-theo /DISABLE`,
        `${SCHTASKS} /End /TN s2code-v2-PC-theo`,
        "repair",
        `${SCHTASKS} /Change /TN s2code-v2-PC-theo /ENABLE`,
        `${SCHTASKS} /Run /TN s2code-v2-PC-theo`,
      ]);
    }),
  );

  it.effect("install stops a Windows launcher whose task was deleted while it ran", () =>
    Effect.gen(function* () {
      const { service, control, commands } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const launcher = new NodeSqlite.DatabaseSync(serviceLauncherLockPath(plan.baseDir));
      launcher.exec("BEGIN EXCLUSIVE");
      control.launcher = launcher;
      // As Win32_Process reports them: conhost quotes only the launcher arguments that need it.
      const host = (baseDir: string) =>
        `C:\\Windows\\System32\\conhost.exe --headless "C:\\t3\\t3.exe" "__service-launcher" "--base-dir" "${baseDir}" "--log-file" "C:\\t3\\x.log"`;
      const launcherOf = (baseDir: string) =>
        `C:\\t3\\t3.exe __service-launcher --base-dir ${baseDir} --log-file C:\\t3\\x.log`;
      control.processes = [
        {
          ProcessId: 4242,
          ParentProcessId: 8,
          Name: "conhost.exe",
          CommandLine: host(plan.baseDir),
        },
        {
          ProcessId: 4243,
          ParentProcessId: 4242,
          Name: "t3.exe",
          CommandLine: launcherOf(plan.baseDir),
        },
        // Another home's launcher keeps running.
        {
          ProcessId: 5252,
          ParentProcessId: 8,
          Name: "conhost.exe",
          CommandLine: host(`${plan.baseDir}2`),
        },
        {
          ProcessId: 5253,
          ParentProcessId: 5252,
          Name: "t3.exe",
          CommandLine: launcherOf(`${plan.baseDir}2`),
        },
      ];
      delete control.task;

      const exit = yield* service.install().pipe(Effect.exit);
      if (launcher.isOpen) launcher.close();

      expect(exit).toMatchObject({ _tag: "Success" });
      expect(commands.filter((command) => command.startsWith(TASKKILL))).toEqual([
        `${TASKKILL} /PID 4242 /F`,
      ]);
    }),
  );

  it.effect("install replaces a Windows task that Task Scheduler cannot load", () =>
    Effect.gen(function* () {
      const { service, control } = yield* makeHarness("win32");
      yield* service.install();
      delete control.task;
      control.taskUnloadable = true;

      const exit = yield* service.install().pipe(Effect.exit);

      expect(exit).toMatchObject({ _tag: "Success" });
      expect(control.task).toMatchObject({ enabled: true });
    }),
  );

  it.effect("repair starts again a Windows launcher whose task was deleted while it ran", () =>
    Effect.gen(function* () {
      const { service, control, commands } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const launcher = new NodeSqlite.DatabaseSync(serviceLauncherLockPath(plan.baseDir));
      launcher.exec("BEGIN EXCLUSIVE");
      control.launcher = launcher;
      control.processes = [
        {
          ProcessId: 4242,
          ParentProcessId: 8,
          Name: "conhost.exe",
          CommandLine: `C:\\Windows\\System32\\conhost.exe --headless "C:\\t3\\t3.exe" "__service-launcher" "--base-dir" "${plan.baseDir}"`,
        },
        { ProcessId: 4243, ParentProcessId: 4242, Name: "t3.exe", CommandLine: null },
      ];
      delete control.task;
      commands.length = 0;

      const repaired = yield* service.withStopped(Effect.succeed("repaired")).pipe(Effect.exit);
      if (launcher.isOpen) launcher.close();

      expect(repaired).toMatchObject({ _tag: "Success", value: "repaired" });
      expect(commands).toContain(`${TASKKILL} /PID 4242 /F`);
      expect(control.task).toMatchObject({ enabled: true });
      expect(commands.at(-1)).toBe(`${SCHTASKS} /Run /TN s2code-v2-PC-theo`);
    }),
  );

  it.effect("hands an in-service install and restart to Task Scheduler on Windows", () =>
    Effect.gen(function* () {
      const {
        service,
        fs,
        statePath,
        commands,
        control,
        makeService,
        markersAtStop,
        markersAtPreparation,
      } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const inside = yield* makeService(undefined, "1.2.4", undefined, true);
      const relayMarker = `${plan.baseDir}/runtime/${DESKTOP_UPDATE_RESTART_MARKER_FILE}`;
      const handoff = [
        `${SCHTASKS} /Create /XML ${plan.unitPath} /TN s2code-v2-PC-theo /F`,
        `${SCHTASKS} /End /TN s2code-v2-PC-theo`,
        `${SCHTASKS} /Run /TN s2code-v2-PC-theo`,
      ];
      commands.length = 0;

      expect(yield* inside.install()).toMatchObject({ handedOff: true, logPath: plan.logPath });
      expect(commands.filter((command) => command.startsWith(`${SCHTASKS} `))).toEqual(handoff);
      expect(parseServiceState(yield* fs.readFileString(statePath))?.activeVersion).toBe("1.2.4");
      expect(
        yield* fs.readFileString(`${plan.baseDir}/runtime/${SERVICE_RESTART_PENDING_FILE}`),
      ).toBe("1.2.4\n");

      expect(markersAtStop).toEqual([true]);
      expect(yield* fs.exists(relayMarker)).toBe(true);
      yield* fs.remove(relayMarker);

      commands.length = 0;
      expect(yield* inside.restart).toBe("queued");
      expect(commands).toEqual(handoff);
      expect(markersAtStop).toEqual([true, true]);
      expect(yield* fs.exists(relayMarker)).toBe(true);
      yield* fs.remove(relayMarker);

      expect(markersAtPreparation).not.toContain(true);
      control.failCommand = handoff[0];
      expect((yield* inside.restart.pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect(markersAtPreparation.at(-1)).toBe(false);
      expect(markersAtStop).toEqual([true, true]);
    }),
  );

  it.effect("keeps an installed launch agent current when the process PATH changes", () =>
    Effect.gen(function* () {
      const { service, makeService } = yield* makeHarness("darwin");
      yield* service.install();

      const restartedService = yield* makeService("/usr/local/bin:/usr/bin:/bin");
      expect((yield* restartedService.status).current).toBe(true);
    }),
  );

  // regression: #17532
  it.effect("puts the runtime an update installs on the launch agent PATH", () =>
    Effect.gen(function* () {
      const { makeService, fs, baseDir, runtime } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const previous = runtime.versionDir;
      const installed = pinnedRuntimePaths(path, baseDir, "1.2.4", "darwin").versionDir;
      // The 1.2.3 CLI, or the 1.2.3 service's own PATH, installs 1.2.4.
      const updated = yield* makeService(
        `/usr/bin:${previous}:/bin`,
        "1.2.4",
        undefined,
        false,
        runtime.entryPath,
      );
      const plan = yield* updated.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/usr/bin:${installed}:/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
    }),
  );

  it.effect("puts the runtime an update installs on PATH through a symlinked T3 home", () =>
    Effect.gen(function* () {
      const { makeService, fs, home, baseDir, runtime } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const linkedBaseDir = path.join(home, "t3-link");
      yield* fs.symlink(baseDir, linkedBaseDir);
      const installed = pinnedRuntimePaths(path, linkedBaseDir, "1.2.4", "darwin").versionDir;
      // The update runs through the link while PATH still names 1.2.3 by its physical path.
      const updated = yield* makeService(
        `/usr/bin:${runtime.versionDir}:/bin`,
        "1.2.4",
        linkedBaseDir,
        false,
        pinnedRuntimePaths(path, linkedBaseDir, "1.2.3", "darwin").entryPath,
      );
      const plan = yield* updated.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/usr/bin:${installed}:/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
    }),
  );

  it.effect("puts the custom home's runtime on PATH when the npm launcher installs it", () =>
    Effect.gen(function* () {
      const { makeService, fs, home, runtime } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const serviceBaseDir = path.join(home, "service-home");
      const installed = pinnedRuntimePaths(path, serviceBaseDir, "1.2.4", "darwin").versionDir;
      yield* fs.makeDirectory(serviceBaseDir);
      yield* fs.writeFileString(path.join(serviceBaseDir, ".product-identity"), "s2code\n");
      // npx runs the default home's pinned runtime, whatever base directory it installs for.
      const updated = yield* makeService(
        "/usr/bin:/bin",
        "1.2.4",
        serviceBaseDir,
        false,
        runtime.entryPath,
      );
      const plan = yield* updated.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/usr/bin:/bin:${installed}:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
    }),
  );

  it.effect("leaves project and package runner directories off the launch agent PATH", () =>
    Effect.gen(function* () {
      const project = yield* HostProcess.WorkingDirectory;
      const { service, fs } = yield* makeHarness(
        "darwin",
        [
          "/opt/homebrew/bin",
          `${project}/node_modules/.bin`,
          "/Users/theo/node_modules/.bin",
          "/Users/theo/.npm/_npx/0123abcd/node_modules/.bin",
          `${project}/bin`,
          "relative/bin",
          "/usr/bin",
        ].join(":"),
      );
      const plan = yield* service.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        "    <key>PATH</key>\n    <string>/opt/homebrew/bin:/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>",
      );
    }),
  );

  it.effect("leaves the enclosing project off the launch agent PATH from a subdirectory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boot-service-project-" });
      const project = path.join(root, "project");
      const linked = path.join(root, "linked");
      yield* fs.makeDirectory(path.join(project, ".git"), { recursive: true });
      yield* fs.makeDirectory(path.join(project, "packages", "app"), { recursive: true });
      yield* fs.symlink(project, linked);
      const { service } = yield* makeHarness(
        "darwin",
        [
          "/opt/homebrew/bin",
          `${project}/bin`,
          `${project}/..tools`,
          `${linked}/bin`,
          `${root}/tools`,
          "/usr/bin",
        ].join(":"),
        undefined,
        undefined,
        path.join(linked, "packages", "app"),
      ).pipe(
        Effect.provideService(HostProcess.WorkingDirectory, path.join(project, "packages", "app")),
      );
      const plan = yield* service.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/opt/homebrew/bin:${root}/tools:/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>`,
      );
    }),
  );

  it.effect("ignores a bootout for an agent that is not loaded", () =>
    Effect.gen(function* () {
      const { service, control } = yield* makeHarness("darwin");
      yield* service.install();
      control.failCommand = "launchctl bootout --wait gui/501/dev.shuv.s2code.v2.service";

      yield* service.install();
      expect((yield* service.status).current).toBe(true);
    }),
  );
  // regression: #29881
  it.effect(
    "waits a bounded time for the user manager lingering starts when it starts after three probes",
    () =>
      Effect.gen(function* () {
        const { service, control } = yield* makeHarness();
        control.linger = "no";
        control.managerReachable = false;
        control.lingerStartsManager = false;
        const clock = yield* Clock.Clock;
        const waited: number[] = [];

        yield* service.install().pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) =>
              Effect.sync(() => {
                if (waited.push(Duration.toMillis(duration)) === 3) {
                  control.managerReachable = true;
                }
              }),
          }),
        );

        expect(waited).toEqual([500, 500, 500]);
        expect((yield* service.status).current).toBe(true);
      }),
  );
});
