/**
 * Upgrades Go projects: bumps the toolchain version in go.mod, updates
 * all module dependencies via go get -u all, and syncs the Dockerfile's
 * golang base image tag with the go directive. Workspace-aware methods
 * also align the whole Go workspace and derived tool/CI pins.
 *
 * @module
 */
import { z } from "npm:zod@4";

const GlobalArgsSchema = z.object({
  workingDirectory: z.string().optional(),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

async function readGoDirective(workdir: string): Promise<string> {
  try {
    const goMod = await Deno.readTextFile(`${workdir}/go.mod`);
    const match = goMod.match(/^go\s+(\S+)/m);
    return match ? `go${match[1]}` : "unknown";
  } catch {
    return "unknown";
  }
}

function parseRequiredModules(goMod: string): Map<string, string> {
  const versions = new Map<string, string>();
  let inRequireBlock = false;
  for (const line of goMod.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("require (")) {
      inRequireBlock = true;
      continue;
    }
    if (inRequireBlock && trimmed.startsWith(")")) {
      inRequireBlock = false;
      continue;
    }
    if (trimmed.startsWith("//")) continue;
    const candidate = inRequireBlock
      ? trimmed
      : trimmed.startsWith("require ")
      ? trimmed.slice("require ".length)
      : "";
    const match = candidate.match(/^(\S+)\s+(v\S+)/);
    if (match) versions.set(match[1], match[2]);
  }
  return versions;
}

const ChangedModuleSchema = z.object({
  module: z.string(),
  previousVersion: z.string(),
  newVersion: z.string(),
});

const UpdateOutputSchema = z.object({
  command: z.string(),
  exitCode: z.number(),
  success: z.boolean(),
  changedModules: z.array(ChangedModuleSchema),
});

function diffRequiredModules(
  previous: Map<string, string>,
  next: Map<string, string>,
): Array<z.infer<typeof ChangedModuleSchema>> {
  return [...next.entries()]
    .filter(([module, version]) => previous.get(module) !== version)
    .map(([module, newVersion]) => ({
      module,
      previousVersion: previous.get(module) ?? "none",
      newVersion,
    }))
    .sort((a, b) => a.module.localeCompare(b.module));
}

const OutputSchema = z.object({
  previousVersion: z.string(),
  newVersion: z.string(),
  command: z.string(),
  exitCode: z.number(),
  success: z.boolean(),
});

const GOLANG_TAG_PATTERN = /golang:(\d+\.\d+(?:\.\d+)?)/g;

/** Extract the version from the go directive in go.mod contents. */
function goModGoVersion(goMod: string): string {
  const match = goMod.match(/^go\s+(\d+\.\d+(?:\.\d+)?)/m);
  if (!match) {
    throw new Error("no go directive found in go.mod");
  }
  return match[1];
}

/** Strip a full Go version to its major.minor form, e.g. "1.27.3" -> "1.27". */
function minorVersion(version: string): string {
  const [major, minor] = version.split(".");
  return `${major}.${minor}`;
}

type SyncResult = {
  content: string;
  previousVersions: string[];
  changed: boolean;
};

/** Rewrite golang base image tags in a Dockerfile to the given minor version. */
function syncGolangFromLines(dockerfile: string, minor: string): SyncResult {
  const previousVersions = [
    ...new Set(
      [...dockerfile.matchAll(GOLANG_TAG_PATTERN)].map((m) => m[1]),
    ),
  ];
  const content = dockerfile.replace(GOLANG_TAG_PATTERN, `golang:${minor}`);
  return { content, previousVersions, changed: content !== dockerfile };
}

const SyncDockerfileOutputSchema = z.object({
  goVersion: z.string(),
  syncedTo: z.string(),
  previousVersions: z.array(z.string()),
  changed: z.boolean(),
  success: z.boolean(),
});

/** Captured result of running a subprocess. */
export type ToolResult = {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
};

/** Runs a command in a directory and resolves with its captured output. */
export type CommandRunner = (
  command: string,
  args: string[],
  options: { cwd: string; env?: Record<string, string> },
) => Promise<ToolResult>;

/** Fetches a URL and resolves with the parsed JSON body. */
export type JsonFetcher = (url: string) => Promise<unknown>;

/** Injectable dependencies used by the workspace sync methods. */
export type WorkspaceDeps = {
  run: CommandRunner;
  fetchJson: JsonFetcher;
};

/** Where a pinned version is read from. */
export type VersionSource =
  | { type: "goModule"; module: string }
  | { type: "goProxy"; module: string }
  | { type: "githubAction"; action: string };

/** Where a pinned version is written to. */
export type VersionTarget =
  | { type: "goMod" }
  | {
    type: "goInstall";
    path: string;
    scope?: "all" | "dockerfiles" | "workflows";
  }
  | { type: "workflowEnv"; names: string[] }
  | { type: "dockerfileArg"; name: string }
  | {
    type: "workflowStepVersion";
    action: string;
    key?: string;
    normalize?: "exact" | "majorMinor";
  }
  | { type: "workflowActionRef" };

/** Copies a version from a source pin to one or more target pins. */
export type SyncRule = {
  source: VersionSource;
  targets: VersionTarget[];
};

/** Options that tune how a workspace sync runs. */
export type WorkspaceSyncOptions = {
  /** Extra environment variables passed to the go commands. */
  env?: Record<string, string>;
  /** Version pin sync rules applied after the Go commands. */
  syncRules?: SyncRule[];
};

const VersionSourceSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("goModule"), module: z.string().min(1) }),
  z.object({ type: z.literal("goProxy"), module: z.string().min(1) }),
  z.object({ type: z.literal("githubAction"), action: z.string().min(1) }),
]);

const VersionTargetSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("goMod") }),
  z.object({
    type: z.literal("goInstall"),
    path: z.string().min(1),
    scope: z.enum(["all", "dockerfiles", "workflows"]).optional(),
  }),
  z.object({
    type: z.literal("workflowEnv"),
    names: z.array(z.string().min(1)).min(1),
  }),
  z.object({
    type: z.literal("dockerfileArg"),
    name: z.string().min(1),
  }),
  z.object({
    type: z.literal("workflowStepVersion"),
    action: z.string().min(1),
    key: z.string().min(1).optional(),
    normalize: z.enum(["exact", "majorMinor"]).optional(),
  }),
  z.object({ type: z.literal("workflowActionRef") }),
]);

const SyncRuleSchema = z.object({
  source: VersionSourceSchema,
  targets: z.array(VersionTargetSchema).min(1),
});

const StepSchema = z.object({
  name: z.string(),
  command: z.string(),
  exitCode: z.number().int(),
  durationMs: z.number().int(),
  output: z.string(),
  truncated: z.boolean(),
});

const VersionsSchema = z.object({
  go: z.string(),
  pins: z.record(z.string(), z.string()),
});

const WorkspaceSyncOutputSchema = z.object({
  ok: z.boolean(),
  mode: z.string(),
  workingDirectory: z.string(),
  workspaceRoot: z.string(),
  versions: VersionsSchema,
  changedFiles: z.array(z.string()),
  steps: z.array(StepSchema),
  error: z.string().optional(),
});

type StepRecord = z.infer<typeof StepSchema>;
type WorkspaceSyncResult = z.infer<typeof WorkspaceSyncOutputSchema>;

const excerptLimit = 4000;

function excerpt(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= excerptLimit
    ? trimmed
    : trimmed.slice(0, excerptLimit) + "\n…";
}

function isTruncated(text: string): boolean {
  return text.trim().length > excerptLimit;
}

function toolOutput(result: ToolResult): string {
  return [result.stdout, result.stderr].filter((s) => s.trim()).join("\n");
}

function normalizePath(path: string): string {
  const absolute = path.startsWith("/") ? path : `${Deno.cwd()}/${path}`;
  const segments: string[] = [];
  for (const segment of absolute.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return "/" + segments.join("/");
}

function dirname(path: string): string {
  const clean = normalizePath(path);
  const index = clean.lastIndexOf("/");
  return index <= 0 ? "/" : clean.slice(0, index);
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function writeIfChanged(path: string, content: string): Promise<void> {
  let current: string | null = null;
  try {
    current = await Deno.readTextFile(path);
  } catch {
    current = null;
  }
  if (current !== content) {
    await Deno.writeTextFile(path, content);
  }
}

/**
 * Walk up from `startDir` and return the nearest directory containing a
 * `go.work` file, or null when there is no workspace.
 */
export async function findWorkspaceRoot(
  startDir: string,
): Promise<string | null> {
  let dir = normalizePath(startDir);
  while (true) {
    if (await exists(`${dir}/go.work`)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Extract the module directories listed by go.work `use` directives. */
export function parseWorkspaceUseDirs(goWork: string): string[] {
  const dirs: string[] = [];
  let inBlock = false;
  for (const raw of goWork.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("//")) continue;
    if (!inBlock) {
      if (line.startsWith("use (")) {
        inBlock = true;
        continue;
      }
      const single = line.match(/^use\s+(.+)$/);
      if (single) dirs.push(stripPathToken(single[1]));
      continue;
    }
    if (line === ")") {
      inBlock = false;
      continue;
    }
    dirs.push(stripPathToken(line));
  }
  return dirs;
}

function stripPathToken(token: string): string {
  const withoutComment = token.split("//")[0].trim();
  if (
    (withoutComment.startsWith('"') && withoutComment.endsWith('"')) ||
    (withoutComment.startsWith("'") && withoutComment.endsWith("'"))
  ) {
    return withoutComment.slice(1, -1);
  }
  return withoutComment;
}

/** Resolve go.work `use` directories to absolute, deduplicated paths. */
export function resolveWorkspaceModules(
  root: string,
  goWork: string,
): string[] {
  const dirs = parseWorkspaceUseDirs(goWork).map((dir) =>
    normalizePath(dir.startsWith("/") ? dir : `${root}/${dir}`)
  );
  return [...new Set(dirs)];
}

/** Return the version from a go.mod `go` directive, or null if absent. */
export function parseGoDirective(content: string): string | null {
  const match = content.match(/^go\s+(\d+(?:\.\d+)?(?:\.\d+)?)\s*$/m);
  return match ? match[1] : null;
}

/** Rewrite the `go` and `toolchain` directives in go.mod content. */
export function rewriteGoDirective(content: string, version: string): string {
  return content.split("\n").map((line) => {
    if (/^go\s+\S+/.test(line)) {
      return line.replace(/^go\s+\S+/, `go ${version}`);
    }
    if (/^toolchain\s+\S+/.test(line)) {
      return line.replace(/^toolchain\s+\S+/, `toolchain go${version}`);
    }
    return line;
  }).join("\n");
}

/** Parse go.mod `require` entries into a module-path to version map. */
export function parseRequiredVersions(content: string): Map<string, string> {
  const versions = new Map<string, string>();
  let inBlock = false;
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("//")) continue;
    if (line.startsWith("require (")) {
      inBlock = true;
      continue;
    }
    if (inBlock && line === ")") {
      inBlock = false;
      continue;
    }
    const candidate = inBlock
      ? line
      : line.startsWith("require ")
      ? line.slice("require ".length)
      : "";
    const match = candidate.match(/^(\S+)\s+(v\S+)/);
    if (match) versions.set(match[1], match[2]);
  }
  return versions;
}

/** Rewrite the version of one module in go.mod `require` entries. */
export function rewriteRequireVersion(
  content: string,
  modulePath: string,
  version: string,
): string {
  return content.split("\n").map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("//")) return line;
    const match = line.match(/^(\s*(?:require\s+)?)(\S+)(\s+)(v\S+)(.*)$/);
    if (match && match[2] === modulePath) {
      return `${match[1]}${match[2]}${match[3]}${version}${match[5]}`;
    }
    return line;
  }).join("\n");
}

function parseSemver(version: string): [number, number, number] | null {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(version.trim());
  if (!match) return null;
  return [
    Number(match[1]),
    Number(match[2] ?? 0),
    Number(match[3] ?? 0),
  ];
}

/**
 * Compare two versions numerically, returning a negative, zero, or positive
 * number for `a` less than, equal to, or greater than `b`.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return a.localeCompare(b);
  if (!pa) return -1;
  if (!pb) return 1;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function withV(version: string): string {
  return version.startsWith("v") ? version : `v${version}`;
}

/** Rewrite `golang:<version>` image tags in a Dockerfile to the given version. */
export function rewriteGolangTags(content: string, minor: string): string {
  return content.replace(
    /golang:(\d+\.\d+(?:\.\d+)?)/g,
    `golang:${minor}`,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Rewrite `go install <path>@<version>` pins to the given version. */
export function rewriteGoInstallPin(
  content: string,
  version: string,
  installPath: string,
): string {
  const pattern = new RegExp(`${escapeRegExp(installPath)}@v?[\\w.-]+`, "g");
  return content.replace(pattern, `${installPath}@${withV(version)}`);
}

/** Rewrite the value of a YAML environment entry such as `GO_VERSION: 1.24`. */
export function rewriteEnvVersion(
  content: string,
  envName: string,
  version: string,
): string {
  const pattern = new RegExp(
    `^(\\s*${escapeRegExp(envName)}:\\s*)\\S+(\\s*)$`,
    "gm",
  );
  return content.replace(pattern, `$1${version}$2`);
}

/** Rewrite the default value of a Dockerfile `ARG NAME=value` entry. */
export function rewriteDockerfileArg(
  content: string,
  argName: string,
  version: string,
): string {
  const pattern = new RegExp(
    `^(\\s*ARG\\s+${escapeRegExp(argName)}=)\\S+(\\s*)$`,
    "gm",
  );
  return content.replace(pattern, `$1${version}$2`);
}

/** Trim a version to its `major.minor` form, preserving any leading `v`. */
export function majorMinorVersion(version: string): string {
  const match = /^(v?)(\d+)\.(\d+)/.exec(version.trim());
  if (!match) {
    throw new Error(`unrecognized version: ${version}`);
  }
  return `${match[1]}${match[2]}.${match[3]}`;
}

/**
 * Set a key on the workflow step that uses `action@...`, optionally
 * normalizing the version to `major.minor`.
 */
export function rewriteWorkflowStepVersion(
  content: string,
  action: string,
  key: string,
  version: string,
  normalize: "exact" | "majorMinor",
): string {
  const lines = content.split("\n");
  const actionPattern = new RegExp(
    `^\\s*(?:-\\s*)?uses:\\s*${escapeRegExp(action)}@`,
  );
  const keyPattern = new RegExp(
    `^(\\s*)(?:${escapeRegExp(key)}:\\s*)(\\S+)(\\s*)$`,
  );
  const stepPattern = /^\s*-\s+(?:name:|uses:)/;
  const formatted = normalize === "majorMinor"
    ? majorMinorVersion(version)
    : version;
  let inStep = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (actionPattern.test(line)) {
      inStep = true;
      continue;
    }
    if (!inStep) continue;
    const match = line.match(keyPattern);
    if (match) {
      lines[i] = `${match[1]}${key}: ${formatted}${match[3]}`;
      inStep = false;
    } else if (stepPattern.test(line)) {
      inStep = false;
    }
  }
  return lines.join("\n");
}

const actionUsePattern = /\buses:\s*([\w.-]+\/[\w.-]+)@([\w.-]+)/g;

/** Rewrite semver-tagged GitHub Action `uses:` refs to the latest versions. */
export function rewriteActionRefs(
  content: string,
  latest: Record<string, string>,
): string {
  return content.replace(actionUsePattern, (whole, action, ref) => {
    if (!/^v\d+(?:\.\d+)*$/.test(ref)) return whole;
    const next = latest[action];
    if (!next) return whole;
    return whole.replace(`@${ref}`, `@${next}`);
  });
}

/**
 * Pick the highest stable version tag, preferring the floating major tag
 * (e.g. v7) when the action publishes one.
 */
export function latestActionRef(tags: string[]): string | null {
  const parsed: Array<{ major: number; tag: string }> = [];
  for (const raw of tags) {
    const tag = raw.replace(/^refs\/tags\//, "");
    const match = /^v(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(tag);
    if (!match) continue;
    parsed.push({ major: Number(match[1]), tag });
  }
  if (parsed.length === 0) return null;
  parsed.sort((a, b) => compareVersions(a.tag, b.tag));
  const highest = parsed[parsed.length - 1];
  const floating = `v${highest.major}`;
  const hasFloating = parsed.some((entry) => entry.tag === floating);
  return hasFloating ? floating : highest.tag;
}

async function listWorkflowFiles(root: string): Promise<string[]> {
  const dir = `${root}/.github/workflows`;
  if (!await exists(dir)) return [];
  const files: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (entry.isFile && /\.(?:ya?ml)$/.test(entry.name)) {
      files.push(`${dir}/${entry.name}`);
    }
  }
  return files.sort();
}

async function listDockerfileDirs(modules: string[]): Promise<string[]> {
  const dirs: string[] = [];
  for (const moduleDir of modules) {
    if (await exists(`${moduleDir}/Dockerfile`)) dirs.push(moduleDir);
  }
  return dirs;
}

async function snapshot(
  paths: string[],
): Promise<Record<string, string | null>> {
  const snap: Record<string, string | null> = {};
  for (const path of paths) {
    try {
      snap[path] = await Deno.readTextFile(path);
    } catch {
      snap[path] = null;
    }
  }
  return snap;
}

function changedPaths(
  before: Record<string, string | null>,
  after: Record<string, string | null>,
  root: string,
): string[] {
  const changed: string[] = [];
  for (const path of Object.keys(before)) {
    if (before[path] === after[path]) continue;
    changed.push(
      path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path,
    );
  }
  return changed.sort();
}

function makeRunner(signal?: AbortSignal): CommandRunner {
  return async (command, args, options) => {
    const startedMs = Date.now();
    let proc: Deno.ChildProcess;
    try {
      // swamp-quality-ignore deno-command: Go and git CLI tools have no swamp primitives; command and args come from fixed call sites and are documented in the extension README
      proc = new Deno.Command(command, {
        args,
        cwd: options.cwd,
        env: options.env,
        stdout: "piped",
        stderr: "piped",
        signal,
      }).spawn();
    } catch (e) {
      throw new Error(`failed to run ${command}: ${(e as Error).message}`);
    }
    const [stdout, stderr, status] = await Promise.all([
      proc.stdout.text(),
      proc.stderr.text(),
      proc.status,
    ]);
    return {
      command: [command, ...args].join(" "),
      exitCode: status.code,
      stdout,
      stderr,
      durationMs: Date.now() - startedMs,
    };
  };
}

async function fetchJsonReal(url: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    throw new Error(`GET ${url} failed (${response.status})`);
  }
  return await response.json();
}

const realDeps: WorkspaceDeps = {
  run: makeRunner(),
  fetchJson: fetchJsonReal,
};

async function runStep(
  steps: StepRecord[],
  deps: WorkspaceDeps,
  name: string,
  command: string,
  args: string[],
  cwd: string,
  env?: Record<string, string>,
): Promise<ToolResult> {
  const result = await deps.run(command, args, { cwd, env });
  const output = toolOutput(result);
  const step: StepRecord = {
    name,
    command: [command, ...args].join(" "),
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    output: excerpt(output),
    truncated: isTruncated(output),
  };
  steps.push(step);
  if (result.exitCode !== 0) {
    throw new Error(
      `${name} failed (exit ${result.exitCode}):\n${step.output}`,
    );
  }
  return result;
}

function encodeGoModulePath(module: string): string {
  return module.replace(/[A-Z]/g, (char) => `!${char.toLowerCase()}`);
}

function sourceKey(source: VersionSource): string {
  switch (source.type) {
    case "goModule":
    case "goProxy":
      return `${source.type}:${source.module}`;
    case "githubAction":
      return `${source.type}:${source.action}`;
  }
}

async function resolveSourceVersion(
  source: VersionSource,
  context: {
    root: string;
    moduleGoMods: Map<string, string>;
    deps: WorkspaceDeps;
    steps: StepRecord[];
  },
): Promise<string> {
  switch (source.type) {
    case "goModule": {
      const versions: string[] = [];
      for (const content of context.moduleGoMods.values()) {
        const version = parseRequiredVersions(content).get(source.module);
        if (version) versions.push(version);
      }
      if (versions.length === 0) return "";
      versions.sort(compareVersions);
      return withV(versions[versions.length - 1]);
    }
    case "goProxy": {
      const payload = await context.deps.fetchJson(
        `https://proxy.golang.org/${encodeGoModulePath(source.module)}/@latest`,
      ) as { Version?: string };
      if (
        !payload || typeof payload.Version !== "string" ||
        !payload.Version.trim()
      ) {
        throw new Error(
          `could not read latest version for Go module ${source.module}`,
        );
      }
      return payload.Version.trim();
    }
    case "githubAction": {
      const result = await context.deps.run(
        "git",
        [
          "ls-remote",
          "--tags",
          "--refs",
          `https://github.com/${source.action}.git`,
        ],
        { cwd: context.root },
      );
      const gitOutput = toolOutput(result);
      context.steps.push({
        name: `resolve ${source.action}`,
        command:
          `git ls-remote --tags --refs https://github.com/${source.action}.git`,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        output: excerpt(gitOutput),
        truncated: isTruncated(gitOutput),
      });
      if (result.exitCode !== 0) {
        throw new Error(
          `could not resolve latest version for ${source.action}: ${
            excerpt(toolOutput(result))
          }`,
        );
      }
      const tags = result.stdout.split("\n").map((line) => line.trim())
        .filter(Boolean).map((line) => {
          const parts = line.split(/\s+/);
          return parts[parts.length - 1];
        });
      const ref = latestActionRef(tags);
      if (!ref) {
        throw new Error(`could not find a release tag for ${source.action}`);
      }
      return ref;
    }
  }
}

/**
 * Run a workspace sync in one of two modes:
 * - "deps": update module deps in workingDirectory, then align the workspace
 *   and apply the configured syncRules.
 * - "go-version": bump Go in workingDirectory, then align go.work, all module
 *   go directives and Dockerfile golang images, and apply the configured
 *   syncRules.
 */
function validateSyncRules(rules: SyncRule[]): void {
  for (const rule of rules) {
    for (const target of rule.targets) {
      if (target.type === "goMod" && rule.source.type !== "goModule") {
        throw new Error("goMod target requires a goModule source");
      }
      if (
        target.type === "workflowActionRef" &&
        rule.source.type !== "githubAction"
      ) {
        throw new Error(
          "workflowActionRef target requires a githubAction source",
        );
      }
    }
  }
}

export async function runWorkspaceSync(
  mode: "deps" | "go-version",
  workingDirectory: string,
  versionArg: string | undefined,
  deps: WorkspaceDeps,
  options: WorkspaceSyncOptions = {},
): Promise<WorkspaceSyncResult> {
  const workdir = normalizePath(workingDirectory);
  const env = options.env ?? {};
  const extraEnv = Object.keys(env).length > 0 ? env : undefined;
  const steps: StepRecord[] = [];
  const versions: { go: string; pins: Record<string, string> } = {
    go: "",
    pins: {},
  };
  const result: WorkspaceSyncResult = {
    ok: false,
    mode,
    workingDirectory: workdir,
    workspaceRoot: "",
    versions,
    changedFiles: [],
    steps,
  };

  let before: Record<string, string | null> | null = null;
  let candidateFiles: string[] = [];
  let root = "";

  try {
    validateSyncRules(options.syncRules ?? []);
    root = await findWorkspaceRoot(workdir) ?? "";
    if (!root) {
      throw new Error(`no go.work found above ${workdir}`);
    }
    result.workspaceRoot = root;
    const goWorkPath = `${root}/go.work`;
    const goWork = await Deno.readTextFile(goWorkPath);
    const modules = resolveWorkspaceModules(root, goWork);
    const dockerfileDirs = await listDockerfileDirs(modules);
    const workflowFiles = await listWorkflowFiles(root);

    candidateFiles = [
      goWorkPath,
      `${root}/go.work.sum`,
      ...modules.flatMap((dir) => [`${dir}/go.mod`, `${dir}/go.sum`]),
      ...dockerfileDirs.map((dir) => `${dir}/Dockerfile`),
      ...workflowFiles,
    ];
    before = await snapshot(candidateFiles);

    if (mode === "deps") {
      await runStep(
        steps,
        deps,
        "go get -u all",
        "go",
        ["get", "-u", "all"],
        workdir,
        extraEnv,
      );
      await runStep(
        steps,
        deps,
        "go work sync",
        "go",
        ["work", "sync"],
        root,
        extraEnv,
      );
    } else {
      const bare = (versionArg ?? "").replace(/^go/, "").trim();
      if (!/^(\d+\.\d+(\.\d+)?|latest)$/.test(bare)) {
        throw new Error(
          `invalid Go version: ${JSON.stringify(versionArg)}`,
        );
      }
      await runStep(
        steps,
        deps,
        "go get go",
        "go",
        ["get", `go@${bare}`],
        workdir,
        extraEnv,
      );
      const appGoMod = await Deno.readTextFile(`${workdir}/go.mod`);
      const newGoVersion = parseGoDirective(appGoMod);
      if (!newGoVersion) {
        throw new Error(`no go directive found in ${workdir}/go.mod`);
      }
      versions.go = newGoVersion;

      for (const moduleDir of modules) {
        const path = `${moduleDir}/go.mod`;
        if (!await exists(path)) continue;
        const content = await Deno.readTextFile(path);
        await writeIfChanged(path, rewriteGoDirective(content, newGoVersion));
      }
      const updatedGoWork = rewriteGoDirective(
        await Deno.readTextFile(goWorkPath),
        newGoVersion,
      );
      await writeIfChanged(goWorkPath, updatedGoWork);

      await runStep(
        steps,
        deps,
        "go work sync",
        "go",
        ["work", "sync"],
        root,
        extraEnv,
      );
    }

    for (const moduleDir of modules) {
      const relative = moduleDir.startsWith(`${root}/`)
        ? moduleDir.slice(root.length + 1)
        : moduleDir;
      await runStep(
        steps,
        deps,
        `go mod tidy (${relative})`,
        "go",
        ["mod", "tidy"],
        moduleDir,
        extraEnv,
      );
    }

    const appGoMod = await Deno.readTextFile(`${workdir}/go.mod`);
    versions.go = parseGoDirective(appGoMod) ?? versions.go;

    const moduleGoMods = new Map<string, string>();
    for (const moduleDir of modules) {
      const path = `${moduleDir}/go.mod`;
      if (!await exists(path)) continue;
      moduleGoMods.set(path, await Deno.readTextFile(path));
    }

    const dockerfileContents = new Map<string, string>();
    for (const moduleDir of dockerfileDirs) {
      const path = `${moduleDir}/Dockerfile`;
      let content = await Deno.readTextFile(path);
      if (versions.go) {
        content = rewriteGolangTags(content, minorVersion(versions.go));
      }
      dockerfileContents.set(path, content);
    }

    const workflowContents = new Map<string, string>();
    for (const path of workflowFiles) {
      workflowContents.set(path, await Deno.readTextFile(path));
    }

    const resolvedSources = new Map<string, string>();
    for (const rule of options.syncRules ?? []) {
      const key = sourceKey(rule.source);
      let version = resolvedSources.get(key);
      if (version === undefined) {
        version = await resolveSourceVersion(rule.source, {
          root,
          moduleGoMods,
          deps,
          steps,
        });
        resolvedSources.set(key, version);
      }
      if (!version) continue;
      versions.pins[key] = version;

      for (const target of rule.targets) {
        switch (target.type) {
          case "goMod": {
            if (rule.source.type !== "goModule") {
              throw new Error("goMod target requires a goModule source");
            }
            for (const [path, content] of moduleGoMods) {
              const current = parseRequiredVersions(content).get(
                rule.source.module,
              );
              if (!current) continue;
              const desired = withV(version);
              if (withV(current) !== desired) {
                moduleGoMods.set(
                  path,
                  rewriteRequireVersion(content, rule.source.module, desired),
                );
              }
            }
            break;
          }
          case "goInstall": {
            const scope = target.scope ?? "all";
            if (scope !== "workflows") {
              for (const [path, content] of dockerfileContents) {
                dockerfileContents.set(
                  path,
                  rewriteGoInstallPin(content, version, target.path),
                );
              }
            }
            if (scope !== "dockerfiles") {
              for (const [path, content] of workflowContents) {
                workflowContents.set(
                  path,
                  rewriteGoInstallPin(content, version, target.path),
                );
              }
            }
            break;
          }
          case "workflowEnv": {
            for (const name of target.names) {
              for (const [path, content] of workflowContents) {
                workflowContents.set(
                  path,
                  rewriteEnvVersion(content, name, version),
                );
              }
            }
            break;
          }
          case "dockerfileArg": {
            for (const [path, content] of dockerfileContents) {
              dockerfileContents.set(
                path,
                rewriteDockerfileArg(content, target.name, version),
              );
            }
            break;
          }
          case "workflowStepVersion": {
            for (const [path, content] of workflowContents) {
              workflowContents.set(
                path,
                rewriteWorkflowStepVersion(
                  content,
                  target.action,
                  target.key ?? "version",
                  version,
                  target.normalize ?? "exact",
                ),
              );
            }
            break;
          }
          case "workflowActionRef": {
            if (rule.source.type !== "githubAction") {
              throw new Error(
                "workflowActionRef target requires a githubAction source",
              );
            }
            const latest = { [rule.source.action]: version };
            for (const [path, content] of workflowContents) {
              workflowContents.set(path, rewriteActionRefs(content, latest));
            }
            break;
          }
        }
      }
    }

    for (const [path, content] of moduleGoMods) {
      await writeIfChanged(path, content);
    }
    for (const [path, content] of dockerfileContents) {
      await writeIfChanged(path, content);
    }
    for (const [path, content] of workflowContents) {
      await writeIfChanged(path, content);
    }

    const after = await snapshot(candidateFiles);
    result.changedFiles = changedPaths(before, after, root);
    result.ok = true;
  } catch (error) {
    result.error = (error as Error).message;
    if (before && root) {
      try {
        result.changedFiles = changedPaths(
          before,
          await snapshot(candidateFiles),
          root,
        );
      } catch {
        result.changedFiles = [];
      }
    }
  }

  return result;
}

const workspaceSyncResource = {
  description:
    "Result of a workspace-aware Go dependency or toolchain sync (steps, versions, changed files)",
  schema: WorkspaceSyncOutputSchema,
  lifetime: "infinite" as const,
  garbageCollection: 10,
};

type Logger = {
  info: (msg: string, props?: Record<string, unknown>) => void;
};

type ExtensionContext = {
  globalArgs: GlobalArgs;
  signal?: AbortSignal;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  logger?: Logger;
};

async function runAndRecord(
  mode: "deps" | "go-version",
  versionArg: string | undefined,
  options: WorkspaceSyncOptions,
  context: ExtensionContext,
  deps: WorkspaceDeps,
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const workdir = context.globalArgs.workingDirectory || Deno.cwd();
  context.logger?.info("Running workspace {mode} sync in {workdir}", {
    mode,
    workdir,
  });
  const runDeps: WorkspaceDeps = context.signal
    ? { ...deps, run: makeRunner(context.signal) }
    : deps;
  const result = await runWorkspaceSync(
    mode,
    workdir,
    versionArg,
    runDeps,
    options,
  );
  const handle = await context.writeResource(
    "workspace-sync",
    "current",
    result as unknown as Record<string, unknown>,
  );
  if (!result.ok) {
    throw new Error(result.error ?? "workspace sync failed");
  }
  context.logger?.info("Workspace sync {mode} updated {count} file(s)", {
    mode,
    count: result.changedFiles.length,
  });
  return { dataHandles: [handle] };
}

/** Model definition for upgrading Go projects. */
export const model = {
  type: "@dismal_swamper/goupgrade",
  version: "2026.12.29.0",
  globalArguments: GlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.09.19.1",
      description: "Version bump, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.11.07.1",
      description:
        "Add sync-dockerfile method and dockerfile-sync resource, no changes to existing resources",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.27.1",
      description:
        "Add workspace-aware update-workspace and bump-workspace methods and the workspace-sync resource",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.27.3",
      description: "Version bump, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.29.0",
      description: "Version bump, no schema changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    result: {
      description: "Result of the Go version bump",
      schema: OutputSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    update: {
      description: "Result of the go get -u all dependency update",
      schema: UpdateOutputSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "dockerfile-sync": {
      description:
        "Result of syncing the Dockerfile golang base image with go.mod",
      schema: SyncDockerfileOutputSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "workspace-sync": workspaceSyncResource,
  },
  methods: {
    bump: {
      description: "Run go get go@<version> to bump the Go toolchain version",
      arguments: z.object({
        version: z.string().describe(
          "Go version to bump to (e.g. 1.23.4), or 'latest'",
        ),
      }),
      execute: async (
        args: { version: string },
        context: {
          globalArgs: GlobalArgs;
          signal?: AbortSignal;
          writeResource: (
            specName: string,
            name: string,
            data: Record<string, unknown>,
          ) => Promise<{ name: string }>;
          logger?: Logger;
        },
      ) => {
        const workdir = context.globalArgs.workingDirectory || Deno.cwd();
        const bareVersion = args.version.replace(/^go/, "").trim();
        if (!/^(\d+\.\d+(\.\d+)?|latest)$/.test(bareVersion)) {
          throw new Error(
            `invalid Go version: ${JSON.stringify(args.version)}`,
          );
        }
        const targetSpec = `go@${bareVersion}`;
        const previousVersion = await readGoDirective(workdir);
        context.logger?.info("Bumping Go toolchain in {workdir} to {version}", {
          workdir,
          version: targetSpec,
        });

        // swamp-quality-ignore deno-command: go get is the toolchain bump primitive; the version is validated above and the Go CLI dependency is documented in the extension README
        const cmd = new Deno.Command("go", {
          args: ["get", targetSpec],
          cwd: workdir,
          signal: context.signal,
        });

        const { code, stderr } = await cmd.output();

        const newVersion = code === 0
          ? await readGoDirective(workdir)
          : targetSpec;
        const handle = await context.writeResource("result", "current", {
          previousVersion,
          newVersion,
          command: `go get ${targetSpec} (in ${workdir})`,
          exitCode: code,
          success: code === 0,
        });

        if (code !== 0) {
          const goGetError = new TextDecoder().decode(stderr).trim();
          throw new Error(
            `go get ${targetSpec} failed (exit ${code})${
              goGetError ? `: ${goGetError}` : ""
            }`,
          );
        }

        context.logger?.info("Bumped Go toolchain in {workdir} to {version}", {
          workdir,
          version: newVersion,
        });
        return { dataHandles: [handle] };
      },
    },
    update: {
      description: "Run go get -u all to update all Go module dependencies",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: {
          globalArgs: GlobalArgs;
          signal?: AbortSignal;
          writeResource: (
            specName: string,
            name: string,
            data: Record<string, unknown>,
          ) => Promise<{ name: string }>;
          logger?: Logger;
        },
      ) => {
        const workdir = context.globalArgs.workingDirectory || Deno.cwd();
        const goModBefore = await Deno.readTextFile(`${workdir}/go.mod`);
        const previous = parseRequiredModules(goModBefore);
        context.logger?.info(
          "Updating Go module dependencies in {workdir}",
          { workdir },
        );

        // swamp-quality-ignore deno-command: go get -u all is the module update primitive; fixed command with no user input and the Go CLI dependency is documented in the extension README
        const cmd = new Deno.Command("go", {
          args: ["get", "-u", "all"],
          cwd: workdir,
          signal: context.signal,
        });

        const { code, stderr } = await cmd.output();

        const goModAfter = code === 0
          ? await Deno.readTextFile(`${workdir}/go.mod`)
          : goModBefore;
        const changedModules = diffRequiredModules(
          previous,
          parseRequiredModules(goModAfter),
        );

        const handle = await context.writeResource("update", "current", {
          command: `go get -u all (in ${workdir})`,
          exitCode: code,
          success: code === 0,
          changedModules,
        });

        if (code !== 0) {
          const goGetError = new TextDecoder().decode(stderr).trim();
          throw new Error(
            `go get -u all failed (exit ${code})${
              goGetError ? `: ${goGetError}` : ""
            }`,
          );
        }

        context.logger?.info("Updated {count} module(s) in {workdir}", {
          workdir,
          count: changedModules.length,
        });
        return { dataHandles: [handle] };
      },
    },
    "sync-dockerfile": {
      description:
        "Sync the Dockerfile's golang base image tag with the go directive in go.mod",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: {
          globalArgs: GlobalArgs;
          writeResource: (
            specName: string,
            name: string,
            data: Record<string, unknown>,
          ) => Promise<{ name: string }>;
          logger?: Logger;
        },
      ) => {
        const workdir = context.globalArgs.workingDirectory || Deno.cwd();
        const goMod = await Deno.readTextFile(`${workdir}/go.mod`);
        const goVersion = goModGoVersion(goMod);
        const minor = minorVersion(goVersion);
        context.logger?.info(
          "Syncing Dockerfile golang image in {workdir} to {version}",
          { workdir, version: minor },
        );

        const dockerfilePath = `${workdir}/Dockerfile`;
        const dockerfile = await Deno.readTextFile(dockerfilePath);
        const { content, previousVersions, changed } = syncGolangFromLines(
          dockerfile,
          minor,
        );

        if (previousVersions.length === 0) {
          await context.writeResource("dockerfile-sync", "current", {
            goVersion,
            syncedTo: minor,
            previousVersions,
            changed: false,
            success: false,
          });
          throw new Error(`no golang base image found in ${dockerfilePath}`);
        }

        if (changed) {
          await Deno.writeTextFile(dockerfilePath, content);
        }

        const handle = await context.writeResource(
          "dockerfile-sync",
          "current",
          {
            goVersion,
            syncedTo: minor,
            previousVersions,
            changed,
            success: true,
          },
        );
        context.logger?.info(
          "Synced Dockerfile golang image in {workdir} to {version}",
          { workdir, version: minor },
        );
        return { dataHandles: [handle] };
      },
    },
    "update-workspace": {
      description:
        "Update module deps with go get -u all, align the workspace via go work sync and go mod tidy, then apply configured version sync rules",
      arguments: z.object({
        env: z.record(z.string(), z.string()).optional().describe(
          'Extra environment variables for go commands (e.g. {"GOPRIVATE": "github.com/acme"})',
        ),
        syncRules: z.array(SyncRuleSchema).optional().describe(
          "Version pin sync rules applied after the Go commands",
        ),
      }),
      execute: async (
        args: { env?: Record<string, string>; syncRules?: SyncRule[] },
        context: ExtensionContext,
      ) =>
        await runAndRecord(
          "deps",
          undefined,
          { env: args.env, syncRules: args.syncRules },
          context,
          realDeps,
        ),
    },
    "bump-workspace": {
      description:
        "Bump Go in go.mod, then align go.work, every workspace module's go directive, and Dockerfile golang images, and apply configured version sync rules",
      arguments: z.object({
        version: z.string().describe(
          "Go version to bump to (e.g. 1.23.4), or 'latest'",
        ),
        env: z.record(z.string(), z.string()).optional().describe(
          'Extra environment variables for go commands (e.g. {"GOPRIVATE": "github.com/acme"})',
        ),
        syncRules: z.array(SyncRuleSchema).optional().describe(
          "Version pin sync rules applied after the Go commands",
        ),
      }),
      execute: async (
        args: {
          version: string;
          env?: Record<string, string>;
          syncRules?: SyncRule[];
        },
        context: ExtensionContext,
      ) =>
        await runAndRecord(
          "go-version",
          args.version,
          { env: args.env, syncRules: args.syncRules },
          context,
          realDeps,
        ),
    },
  },
};
