import { spawnSync } from "node:child_process";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DoctorCheck } from "./diagnostics.js";
import { DecisionError } from "./errors.js";

// `verdict setup codex|claude-code|pi`: adds the action-policy hook to a host's
// configuration. It previews by default and never changes the host's permission settings.
// docs/adr/0002-host-setup-previews-first.md gives the reasons.

export const hostIds = ["codex", "claude-code", "pi"] as const;
export type HostId = (typeof hostIds)[number];

// Where a hook file applies: every project, one shared project, or one project on this
// machine only.
export const hookScopes = ["user", "project", "local"] as const;
export type HookScope = (typeof hookScopes)[number];

const serverName = "decision-models";
const policyTool = "decision_action_policy";

// The PreToolUse matcher group of each hook integration. A test keeps each one equal to
// integrations/<host>/hooks.json, which the package does not ship.
function hookGroup(matcher: string, output: string) {
  return {
    matcher,
    hooks: [
      {
        type: "mcp_tool",
        server: serverName,
        tool: policyTool,
        input: { tool_name: "${tool_name}", tool_input: "${tool_input}", output },
        timeout: 30,
        statusMessage: "Checking decision policy",
      },
    ],
  };
}

type HostSpec = {
  label: string;
  program: string;
  // The version in docs/compatibility.md. A test keeps them equal.
  checkedVersion: string;
  // The hook file of each hook scope that the host's documentation names.
  files: Partial<Record<HookScope, (cwd: string) => string>>;
  group?: ReturnType<typeof hookGroup>;
  readme: string;
};

export const hostSpecs: Record<HostId, HostSpec> = {
  codex: {
    label: "Codex",
    program: "codex",
    checkedVersion: "0.177.1",
    files: {
      user: () => join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "hooks.json"),
      project: (cwd) => join(cwd, ".codex", "hooks.json"),
    },
    group: hookGroup("^(Bash|apply_patch|Edit|Write)$", "codex_pre_tool_use"),
    readme: "integrations/codex/README.md",
  },
  "claude-code": {
    label: "Claude Code",
    program: "claude",
    checkedVersion: "2.1.333",
    files: {
      user: () => join(homedir(), ".claude", "settings.json"),
      project: (cwd) => join(cwd, ".claude", "settings.json"),
      local: (cwd) => join(cwd, ".claude", "settings.local.json"),
    },
    group: hookGroup("Bash|PowerShell|Edit|Write", "claude_code_pre_tool_use"),
    readme: "integrations/claude-code/README.md",
  },
  pi: {
    label: "Pi",
    program: "pi",
    checkedVersion: "1.10.0",
    files: {},
    readme: "integrations/pi/README.md",
  },
};

export function isHostId(value: string): value is HostId {
  return hostIds.some((id) => id === value);
}

function isHookScope(value: string): value is HookScope {
  return hookScopes.some((hookScope) => hookScope === value);
}

function parseVersion(text: string): number[] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? match.slice(1).map(Number) : undefined;
}

function compareVersions(left: number[], right: number[]): number {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

export type HostVersion = { version: string; newer: boolean };

// Runs `<program> --version`. An older version or one that cannot be read is an error,
// because the hook format may differ. A newer version only warns.
export function readHostVersion(host: HostId): HostVersion {
  const { label, program, checkedVersion } = hostSpecs[host];
  const child = spawnSync(program, ["--version"], { encoding: "utf8", timeout: 10_000 });
  const parsed = child.status === 0 ? parseVersion(child.stdout) : undefined;
  if (parsed === undefined) {
    throw new DecisionError(
      "configuration",
      `Could not read the ${label} version from \`${program} --version\`. Install ${label} ${checkedVersion} or later, or add it to PATH.`,
    );
  }
  const version = parsed.join(".");
  const order = compareVersions(parsed, parseVersion(checkedVersion) ?? []);
  if (order < 0) {
    throw new DecisionError(
      "configuration",
      `${label} ${version} is older than ${checkedVersion}, the version Verdict Kit checked. Upgrade ${label}, or add the hook by hand from ${hostSpecs[host].readme}.`,
    );
  }
  return { version, newer: order > 0 };
}

// The hook file that --file names, or the one that the host documents for --scope.
export function chooseHookFile(
  host: HostId,
  { hookScope, file }: { hookScope?: string; file?: string },
  cwd: string,
): string {
  if (file !== undefined) return resolve(cwd, file);
  const { label, files } = hostSpecs[host];
  const path = hookScope !== undefined && isHookScope(hookScope) ? files[hookScope] : undefined;
  if (path !== undefined) return path(cwd);
  const known = hookScopes.filter((name) => files[name] !== undefined);
  const hint = `Choose --scope ${known.join(" or ")}, or --file <path>.`;
  throw new DecisionError(
    "invalid_request",
    hookScope === undefined ? hint : `${label} has no ${hookScope} hook file. ${hint}`,
  );
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPolicyHook(hook: unknown): boolean {
  return (
    isObject(hook) &&
    hook.type === "mcp_tool" &&
    hook.server === serverName &&
    hook.tool === policyTool
  );
}

// The PreToolUse matcher groups that call the policy tool.
function policyGroups(hookFile: JsonObject): JsonObject[] {
  const hooks = isObject(hookFile.hooks) ? hookFile.hooks.PreToolUse : undefined;
  if (!Array.isArray(hooks)) return [];
  return hooks.filter(
    (group): group is JsonObject =>
      isObject(group) && Array.isArray(group.hooks) && group.hooks.some(isPolicyHook),
  );
}

export type HookPlan = {
  host: HostId;
  path: string;
  exists: boolean;
  // True when the file already has the policy hook, so setup writes nothing.
  present: boolean;
  // The file after the change.
  content: string;
  group: JsonObject;
};

function unsupported(path: string, reason: string, host: HostId): DecisionError {
  return new DecisionError(
    "configuration",
    `Cannot edit ${path}: ${reason} Add the hook by hand from ${hostSpecs[host].readme}.`,
  );
}

// Reads a JSON hook file. Any other shape is an error, so setup never guesses.
function readHookFile(path: string, host: HostId): JsonObject | undefined {
  if (!existsSync(path)) return undefined;
  let hookFile: unknown;
  try {
    hookFile = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw unsupported(path, "the file is not valid JSON.", host);
  }
  if (!isObject(hookFile)) throw unsupported(path, "the file is not a JSON object.", host);
  if (hookFile.hooks !== undefined && !isObject(hookFile.hooks)) {
    throw unsupported(path, "its hooks value is not an object.", host);
  }
  if (isObject(hookFile.hooks) && hookFile.hooks.PreToolUse !== undefined) {
    if (!Array.isArray(hookFile.hooks.PreToolUse)) {
      throw unsupported(path, "its hooks.PreToolUse value is not a list.", host);
    }
  }
  return hookFile;
}

// True when a Codex config.toml declares hooks. Codex also writes the hooks that the user
// trusted under [hooks.state], and those records declare no hook. Anything else under
// hooks counts, so an event that Codex adds later still stops setup.
function declaresCodexHooks(toml: string): boolean {
  const notState = (rest: string) => !/^"?state"?\s*([.=\]]|$)/.test(rest.trim());
  let table: string | undefined;
  for (const line of toml.split("\n")) {
    const header = /^\s*\[\[?\s*([^\]]*?)\s*\]\]?\s*(#.*)?$/.exec(line);
    if (header) {
      table = header[1];
      const nested = /^hooks\s*\.(.*)$/.exec(table);
      if (nested && notState(nested[1])) return true;
      continue;
    }
    const key = /^\s*([A-Za-z0-9_."-]+?)\s*=/.exec(line)?.[1];
    if (key === undefined) continue;
    if (table === "hooks" && notState(key)) return true;
    // A root key such as hooks = { ... } or hooks.PreToolUse = [ ... ].
    const root = table === undefined ? /^hooks\s*(\.(.*))?$/.exec(key) : null;
    if (root && (root[2] === undefined || notState(root[2]))) return true;
  }
  return false;
}

// Plans the change to one hook file. Other keys keep their values and order.
export function planHook(host: HostId, path: string): HookPlan {
  const { group } = hostSpecs[host];
  if (group === undefined) {
    throw new DecisionError("invalid_request", `${hostSpecs[host].label} has no hook file.`);
  }
  if (!path.endsWith(".json")) throw unsupported(path, "setup edits only JSON files.", host);
  // Codex loads hooks from config.toml next to hooks.json too. Setup cannot edit TOML.
  const toml = join(dirname(path), "config.toml");
  if (host === "codex" && existsSync(toml)) {
    if (declaresCodexHooks(readFileSync(toml, "utf8"))) {
      throw unsupported(path, `${toml} also declares hooks, and setup cannot edit TOML.`, host);
    }
  }
  // A linked file, such as one from a dotfiles repository, keeps its link: setup backs up
  // and replaces the file that the link points to.
  const target = existsSync(path) ? realpathSync(path) : path;
  const hookFile = readHookFile(target, host);
  const exists = hookFile !== undefined;
  const current = hookFile ?? {};
  const present = policyGroups(current).length > 0;
  const hooks = isObject(current.hooks) ? current.hooks : {};
  const preToolUse = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const updated = present
    ? current
    : { ...current, hooks: { ...hooks, PreToolUse: [...preToolUse, group] } };
  return {
    host,
    path: target,
    exists,
    present,
    content: JSON.stringify(updated, null, 2) + "\n",
    group,
  };
}

export type AppliedHook = { path: string; backup?: string };

// Copies an existing file to a backup, then replaces it through a temporary file in the
// same directory, so a reader sees either the old or the new file. The new file keeps
// the old file's mode; a created file is readable only by its owner.
export function applyHook({ path, exists, content }: HookPlan): AppliedHook {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = exists ? `${path}.verdict-backup-${stamp}` : undefined;
  const mode = exists ? statSync(path).mode & 0o777 : 0o600;
  const temporary = `${path}.verdict-${process.pid}.tmp`;
  try {
    if (backup !== undefined) copyFileSync(path, backup, constants.COPYFILE_EXCL);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, content, { mode, flag: "wx" });
    // The process umask can narrow the mode of a new file.
    chmodSync(temporary, mode);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    const reason = error instanceof Error ? error.message : String(error);
    throw new DecisionError("configuration", `Could not write ${path}: ${reason}`);
  }
  return { path, ...(backup === undefined ? {} : { backup }) };
}

// Quotes a path for a POSIX shell command.
function quote(path: string): string {
  return `'${path.replaceAll("'", "'\\''")}'`;
}

// The built MCP server next to this module.
const serverEntry = fileURLToPath(new URL("./index.js", import.meta.url));

function registerCommand(host: HostId): string {
  const options =
    host === "pi"
      ? ' --exposure codemode --description "Structured engineering decisions and action policy"'
      : host === "claude-code"
        ? " --scope user"
        : "";
  return `${hostSpecs[host].program} mcp add ${serverName}${options} -- node ${serverEntry}`;
}

function versionLine(host: HostId, { version, newer }: HostVersion): string {
  const { label, checkedVersion } = hostSpecs[host];
  return newer
    ? `${label} ${version} is newer than ${checkedVersion}, the version Verdict Kit checked. Check the hook in ${label} after setup.`
    : `${label} ${version}.`;
}

function registerSteps(host: HostId): string[] {
  const flag = host === "codex" ? "--env" : "-e";
  return [
    `Register the MCP server, if ${hostSpecs[host].label} does not list ${serverName} yet:`,
    `  ${registerCommand(host)}`,
    `Add ${flag} NAME=value before -- for each setting from \`verdict init\`.`,
  ];
}

// The --json report of `verdict setup codex|claude-code`.
export type SetupReport = HostVersion & {
  host: HostId;
  path: string;
  exists: boolean;
  present: boolean;
  applied: boolean;
  backup?: string;
  group: JsonObject;
  register: string;
};

export function setupReport(
  { host, path, exists, present, group }: HookPlan,
  version: HostVersion,
  applied?: AppliedHook,
): SetupReport {
  return {
    host,
    ...version,
    path,
    exists,
    present,
    applied: applied !== undefined,
    ...(applied?.backup === undefined ? {} : { backup: applied.backup }),
    group,
    register: registerCommand(host),
  };
}

export function formatPreview(plan: HookPlan, version: HostVersion): string {
  const { host, path, exists, present, group } = plan;
  const lines = [versionLine(host, version), ""];
  if (present) {
    lines.push(`${path} already has the ${serverName} hook. Setup changes nothing.`);
  } else {
    lines.push(
      `Setup would ${exists ? "change" : "create"} ${path}.`,
      "It adds this PreToolUse matcher group and keeps every other setting:",
      "",
      JSON.stringify(group, null, 2),
      "",
      "Run the command again with --apply to write the file. Setup keeps a backup.",
    );
  }
  lines.push("", ...registerSteps(host));
  return lines.join("\n");
}

export function formatApplied(host: HostId, { path, backup }: AppliedHook): string {
  const { label } = hostSpecs[host];
  const restart =
    host === "codex"
      ? "Restart Codex, then open /hooks and trust the new hook. Codex skips a hook until you trust it."
      : "Restart Claude Code, then open /hooks to confirm the PreToolUse hook.";
  return [
    backup === undefined ? `Created ${path}.` : `Changed ${path}. The backup is ${backup}.`,
    "",
    restart,
    `${label} permission settings are unchanged. They still decide what runs.`,
    "",
    "To roll back, run:",
    backup === undefined ? `  rm ${quote(path)}` : `  mv ${quote(backup)} ${quote(path)}`,
    "",
    ...registerSteps(host),
  ].join("\n");
}

// The commands that set up Pi: register the MCP server, then link the extension.
export function piCommands(): string[] {
  return [
    registerCommand("pi"),
    "ln -s <checkout>/integrations/pi/decision-policy.ts ~/.pi/agent/extensions/decision-policy.ts",
  ];
}

export function formatPiPreview(version: HostVersion): string {
  const [register, link] = piCommands();
  return [
    versionLine("pi", version),
    "",
    "Setup only previews for Pi. Pi loads the policy as an extension, not from a hook file.",
    "",
    "1. Register the MCP server:",
    `  ${register}`,
    "2. Link the policy extension from a Verdict Kit checkout:",
    `  ${link}`,
    "",
    `See ${hostSpecs.pi.readme} for the provider settings.`,
  ].join("\n");
}

function policyHook(group: JsonObject): JsonObject | undefined {
  return Array.isArray(group.hooks) ? group.hooks.find(isPolicyHook) : undefined;
}

// The permission mode that Claude Code uses: local settings override project settings,
// and project settings override user settings.
function claudePermissionMode(files: Array<{ path: string; hookFile: JsonObject }>): string {
  for (const { path, hookFile } of [...files].reverse()) {
    const mode = isObject(hookFile.permissions) ? hookFile.permissions.defaultMode : undefined;
    if (typeof mode === "string") return `The permission mode is ${mode}, from ${path}.`;
  }
  return "The permission mode is default.";
}

type CopyCheck = { status: "pass" | "warn"; detail: string };

// The matcher, timeout and failure behavior of one copy of the policy hook.
function copyChecks(
  copy: JsonObject,
  bundledMatcher: string | undefined,
  serverTimeoutMs: number,
  label: string,
): Record<"matcher" | "timeout" | "failure", CopyCheck> {
  const matcher = String(copy.matcher);
  const hook = policyHook(copy);
  const timeout = typeof hook?.timeout === "number" ? hook.timeout : undefined;
  const serverSeconds = serverTimeoutMs / 1000;
  return {
    matcher:
      matcher === bundledMatcher
        ? { status: "pass", detail: `The hook covers ${matcher}.` }
        : {
            status: "warn",
            detail: `The hook covers ${matcher}, not ${String(bundledMatcher)}. Other tools run without a policy check.`,
          },
    timeout:
      timeout === undefined
        ? { status: "warn", detail: `The hook sets no timeout, so the ${label} default applies.` }
        : timeout * 1000 > serverTimeoutMs
          ? {
              status: "pass",
              detail: `The hook waits ${timeout} s, longer than the ${serverSeconds} s server deadline.`,
            }
          : {
              status: "warn",
              detail: `The hook waits ${timeout} s, but the server deadline is ${serverSeconds} s. Set DECISION_ACTION_POLICY_TIMEOUT_MS below the hook timeout.`,
            },
    failure: {
      status: "pass",
      detail:
        hook?.onFailure === "block"
          ? "The host blocks the tool call when the server is unavailable or the hook times out."
          : "Native permissions decide when the server is unavailable or the hook times out.",
    },
  };
}

// The steps that `verdict doctor --host` checks, in report order.
export function hostCheckSteps(host: HostId): string[] {
  return host === "pi"
    ? ["version", "extension"]
    : ["version", "hook", "matcher", "timeout", "failure", "permissions"];
}

// The checks for `verdict doctor --host`. They read the host's hook files and never
// change them. serverTimeoutMs is the action-policy deadline of the MCP server.
export function hostChecks(host: HostId, serverTimeoutMs: number, cwd: string): DoctorCheck[] {
  const { label, files, group } = hostSpecs[host];
  const checks: DoctorCheck[] = [];
  const add = (step: string, status: DoctorCheck["status"], detail: string) =>
    checks.push({ name: `${host} ${step}`, status, detail });
  try {
    const version = readHostVersion(host);
    add("version", version.newer ? "warn" : "pass", versionLine(host, version));
  } catch (error) {
    if (!(error instanceof DecisionError)) throw error;
    add("version", "fail", error.message);
  }

  if (host === "pi") {
    const directory = join(homedir(), ".pi", "agent", "extensions");
    const found = ["decision-policy.ts", "decision-status.ts"]
      .map((name) => join(directory, name))
      .filter((path) => existsSync(path));
    if (found.length > 0) add("extension", "pass", `Pi loads ${found.join(" and ")}.`);
    else
      add("extension", "fail", `${directory} has no policy extension. Run \`verdict setup pi\`.`);
    return checks;
  }

  // Every documented hook file that exists, in user, project, local order.
  const read: Array<{ path: string; hookFile: JsonObject }> = [];
  try {
    for (const hookScope of hookScopes) {
      const path = files[hookScope]?.(cwd);
      const hookFile = path === undefined ? undefined : readHookFile(path, host);
      if (path !== undefined && hookFile !== undefined) read.push({ path, hookFile });
    }
  } catch (error) {
    if (!(error instanceof DecisionError)) throw error;
    add("hook", "fail", error.message);
    return checks;
  }
  const installed = read.flatMap(({ path, hookFile }) =>
    policyGroups(hookFile).map((found) => ({ path, group: found })),
  );
  const skip = "Skipped after an earlier check.";
  if (installed.length === 0) {
    add(
      "hook",
      "fail",
      `No ${label} hook file has the ${serverName} hook. Run \`verdict setup ${host}\`.`,
    );
    for (const step of ["matcher", "timeout", "failure"]) add(step, "skip", skip);
  } else {
    const paths = [...new Set(installed.map(({ path }) => path))];
    if (installed.length === 1) add("hook", "pass", `The hook is in ${paths[0]}.`);
    else {
      add(
        "hook",
        "warn",
        `The hook is in ${paths.join(", ")}. ${label} runs every copy, so the policy runs ${installed.length} times for each tool call. Keep one.`,
      );
    }
    // Each copy runs, so each step reports its worst copy, named by its file when there
    // is more than one.
    const results = installed.map(({ path, group: copy }) => ({
      path,
      ...copyChecks(copy, group?.matcher, serverTimeoutMs, label),
    }));
    for (const step of ["matcher", "timeout", "failure"] as const) {
      const status = results.some((result) => result[step].status === "warn") ? "warn" : "pass";
      const details = results
        .filter((result) => result[step].status === status)
        .map(({ path, [step]: { detail } }) =>
          installed.length === 1 ? detail : `${path}: ${detail}`,
        );
      add(step, status, [...new Set(details)].join(" "));
    }
  }

  if (host === "claude-code") add("permissions", "pass", claudePermissionMode(read));
  else
    add(
      "permissions",
      "skip",
      "Codex keeps its permissions in config.toml, which doctor does not read.",
    );
  return checks;
}
