import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  latestActionRef,
  majorMinorVersion,
  model,
  parseRequiredVersions,
  parseWorkspaceUseDirs,
  rewriteActionRefs,
  rewriteDockerfileArg,
  rewriteEnvVersion,
  rewriteGoInstallPin,
  rewriteGolangTags,
  rewriteRequireVersion,
  rewriteWorkflowStepVersion,
  runWorkspaceSync,
  type SyncRule,
  type ToolResult,
  type WorkspaceDeps,
} from "./goupgrade.ts";

const TEMPL_MODULE = "github.com/a-h/templ";
const TEMPL_INSTALL = "github.com/a-h/templ/cmd/templ";

function ok(command: string, stdout = ""): ToolResult {
  return { command, exitCode: 0, stdout, stderr: "", durationMs: 1 };
}

async function writeFile(path: string, content: string): Promise<void> {
  await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  await Deno.writeTextFile(path, content);
}

async function makeWorkspace(): Promise<string> {
  const root = await Deno.makeTempDir({ prefix: "goupgrade-repo-" });
  await writeFile(
    `${root}/go.work`,
    `go 1.27.5\n\nuse (\n\t./apps/atomic\n\t./apps/bookman\n\t./pkgs/lib\n)\n`,
  );
  await writeFile(
    `${root}/apps/atomic/go.mod`,
    `module example.com/atomic\n\ngo 1.27.5\n\nrequire (\n\tgithub.com/a-h/templ v0.3.1020\n\tgithub.com/go-chi/chi/v5 v5.3.2\n)\n`,
  );
  await writeFile(
    `${root}/apps/bookman/go.mod`,
    `module example.com/bookman\n\ngo 1.27.5\n\nrequire github.com/a-h/templ v0.3.1020\n`,
  );
  await writeFile(
    `${root}/pkgs/lib/go.mod`,
    `module example.com/lib\n\ngo 1.27.5\n\nrequire github.com/go-chi/chi/v5 v5.3.2\n`,
  );
  const dockerfile = `FROM golang:1.27-alpine AS builder\n` +
    `RUN go install github.com/a-h/templ/cmd/templ@v0.3.1020\n` +
    `ARG TAILWIND_VERSION=4.2.2\n`;
  await writeFile(`${root}/apps/atomic/Dockerfile`, dockerfile);
  await writeFile(`${root}/apps/bookman/Dockerfile`, dockerfile);
  await writeFile(
    `${root}/pkgs/lib/Dockerfile`,
    `FROM golang:1.27-alpine AS lib-builder\n`,
  );
  const ciWorkflow = `env:\n  TEMPL_VERSION: v0.3.1020\n` +
    `jobs:\n  lint:\n    steps:\n` +
    `      - uses: actions/checkout@v7\n` +
    `      - uses: actions/setup-go@v6\n` +
    `      - uses: golangci/golangci-lint-action@v9\n` +
    `        with:\n          version: v2.15\n          working-directory: apps/atomic\n` +
    `      - run: go install "github.com/a-h/templ/cmd/templ@$TEMPL_VERSION"\n`;
  await writeFile(`${root}/.github/workflows/atomic-ci.yml`, ciWorkflow);
  await writeFile(`${root}/.github/workflows/bookman-ci.yml`, ciWorkflow);
  await writeFile(
    `${root}/.github/workflows/govulncheck.yml`,
    `jobs:\n  scan:\n    steps:\n      - run: go install github.com/a-h/templ/cmd/templ@v0.3.1020\n`,
  );
  return root;
}

Deno.test("goupgrade workspace - parseWorkspaceUseDirs handles block and single use", () => {
  const parsed = parseWorkspaceUseDirs(
    `go 1.27.5\n\nuse (\n\t./apps/atomic\n\t"./pkgs/lib" // comment\n)\nuse ./tools\n`,
  );
  assertEquals(parsed, ["./apps/atomic", "./pkgs/lib", "./tools"]);
});

Deno.test("goupgrade workspace - parseRequiredVersions handles blocks and single requires", () => {
  const versions = parseRequiredVersions(
    `module x\n\ngo 1.27.5\n\nrequire github.com/a-h/templ v0.3.1020\n\nrequire (\n\tgithub.com/go-chi/chi/v5 v5.3.2 // indirect\n)\n`,
  );
  assertEquals(versions.get("github.com/a-h/templ"), "v0.3.1020");
  assertEquals(versions.get("github.com/go-chi/chi/v5"), "v5.3.2");
});

Deno.test("goupgrade workspace - rewriteRequireVersion updates direct and indirect requires", () => {
  const content =
    `require github.com/a-h/templ v0.3.1020\nrequire (\n\tgithub.com/a-h/templ v0.3.1020 // indirect\n)\n`;
  const updated = rewriteRequireVersion(
    content,
    "github.com/a-h/templ",
    "v0.3.1118",
  );
  assertEquals(updated.includes("v0.3.1020"), false);
  assertEquals(updated.match(/v0\.3\.1118/g)?.length, 2);
});

Deno.test("goupgrade workspace - rewrite helpers update every version pin", () => {
  const dockerfile = `FROM golang:1.27-alpine\n` +
    `FROM golang:1.27-alpine AS builder\n` +
    `RUN go install github.com/a-h/templ/cmd/templ@v0.3.1020\n` +
    `ARG TAILWIND_VERSION=4.2.2\n`;
  let updated = rewriteGolangTags(dockerfile, "1.28");
  updated = rewriteGoInstallPin(updated, "v0.3.1118", TEMPL_INSTALL);
  updated = rewriteDockerfileArg(updated, "TAILWIND_VERSION", "4.3.0");
  assertEquals(updated.includes("golang:1.27"), false);
  assertEquals(updated.match(/golang:1\.28-alpine/g)?.length, 2);
  assertEquals(updated.includes("templ@v0.3.1118"), true);
  assertEquals(updated.includes("ARG TAILWIND_VERSION=4.3.0"), true);

  const workflow = `env:\n  TEMPL_VERSION: v0.3.1020\n` +
    `steps:\n  - uses: actions/checkout@v7\n` +
    `  - uses: golangci/golangci-lint-action@v9\n    with:\n      version: v2.15\n` +
    `  - run: go install github.com/a-h/templ/cmd/templ@v0.3.1020\n`;
  let wf = rewriteEnvVersion(workflow, "TEMPL_VERSION", "v0.3.1118");
  wf = rewriteGoInstallPin(wf, "v0.3.1118", TEMPL_INSTALL);
  wf = rewriteWorkflowStepVersion(
    wf,
    "golangci/golangci-lint-action",
    "version",
    "v2.16.3",
    "majorMinor",
  );
  wf = rewriteActionRefs(wf, {
    "actions/checkout": "v8",
    "golangci/golangci-lint-action": "v10",
  });
  assertEquals(wf.includes("TEMPL_VERSION: v0.3.1118"), true);
  assertEquals(wf.includes("templ@v0.3.1118"), true);
  assertEquals(wf.includes("version: v2.16"), true);
  assertEquals(wf.includes("actions/checkout@v8"), true);
  assertEquals(wf.includes("golangci/golangci-lint-action@v10"), true);
});

Deno.test("goupgrade workspace - latestActionRef prefers floating major tag", () => {
  assertEquals(latestActionRef(["refs/tags/v6", "refs/tags/v7"]), "v7");
  assertEquals(
    latestActionRef(["refs/tags/v6.1.0", "refs/tags/v7.0.1", "refs/tags/v7"]),
    "v7",
  );
  assertEquals(
    latestActionRef(["refs/tags/v6.1.0", "refs/tags/v7.0.1"]),
    "v7.0.1",
  );
  assertEquals(latestActionRef([]), null);
});

Deno.test("goupgrade workspace - majorMinorVersion preserves v prefix", () => {
  assertEquals(majorMinorVersion("v2.16.3"), "v2.16");
  assertEquals(majorMinorVersion("2.17.0"), "2.17");
  assertEquals(majorMinorVersion("v4.3"), "v4.3");
});

Deno.test("goupgrade workspace - methods accept env and syncRules", () => {
  const rules: SyncRule[] = [{
    source: { type: "goModule", module: TEMPL_MODULE },
    targets: [
      { type: "goMod" },
      { type: "goInstall", path: TEMPL_INSTALL },
      { type: "workflowEnv", names: ["TEMPL_VERSION"] },
    ],
  }];
  const update = model.methods["update-workspace"].arguments.parse({
    env: { GOPRIVATE: "github.com/acme" },
    syncRules: rules,
  });
  assertEquals(update.env, { GOPRIVATE: "github.com/acme" });
  assertEquals(update.syncRules?.length, 1);
  assertEquals(model.methods["update-workspace"].arguments.parse({}), {});
  const bump = model.methods["bump-workspace"].arguments.parse({
    version: "latest",
    env: { GOPRIVATE: "github.com/acme" },
    syncRules: rules,
  });
  assertEquals(bump.env, { GOPRIVATE: "github.com/acme" });
  assertEquals(bump.syncRules?.length, 1);
});

Deno.test("goupgrade workspace - update-workspace updates deps, aligns modules, and syncs CI/Dockerfile pins", async () => {
  const root = await makeWorkspace();
  const invocations: {
    line: string;
    env?: Record<string, string>;
  }[] = [];
  const deps: WorkspaceDeps = {
    run: async (command, args, options) => {
      invocations.push({
        line: `${command} ${args.join(" ")} @ ${options.cwd}`,
        env: options.env,
      });
      if (command === "go" && args.join(" ") === "get -u all") {
        await writeFile(
          `${root}/apps/atomic/go.mod`,
          `module example.com/atomic\n\ngo 1.27.5\n\nrequire (\n\tgithub.com/a-h/templ v0.3.1118\n\tgithub.com/go-chi/chi/v5 v5.3.2\n)\n`,
        );
        return ok(command);
      }
      if (command === "go" && args.join(" ") === "work sync") {
        for (
          const mod of [
            `${root}/apps/bookman/go.mod`,
            `${root}/pkgs/lib/go.mod`,
          ]
        ) {
          const content = await Deno.readTextFile(mod);
          if (content.includes("github.com/a-h/templ")) {
            await Deno.writeTextFile(
              mod,
              rewriteRequireVersion(
                content,
                "github.com/a-h/templ",
                "v0.3.1118",
              ),
            );
          }
        }
        return ok(command);
      }
      if (command === "git") {
        const action = args[args.length - 1]
          .replace("https://github.com/", "")
          .replace(/\.git$/, "");
        const tags: Record<string, string> = {
          "actions/checkout":
            "abc\trefs/tags/v7\nabc\trefs/tags/v8\nabc\trefs/tags/v8.0.0\n",
          "actions/setup-go": "abc\trefs/tags/v6\nabc\trefs/tags/v6.2.0\n",
          "golangci/golangci-lint-action":
            "abc\trefs/tags/v9\nabc\trefs/tags/v10\n",
        };
        return ok(command, tags[action] ?? "");
      }
      return ok(command);
    },
    fetchJson: async (url) => {
      if (url.includes("golangci-lint")) return { Version: "v2.16.3" };
      throw new Error(`unexpected fetch: ${url}`);
    },
  };

  try {
    const syncRules: SyncRule[] = [
      {
        source: { type: "goModule", module: TEMPL_MODULE },
        targets: [
          { type: "goMod" },
          { type: "goInstall", path: TEMPL_INSTALL },
          { type: "workflowEnv", names: ["TEMPL_VERSION"] },
        ],
      },
      {
        source: {
          type: "goProxy",
          module: "github.com/golangci/golangci-lint/v2",
        },
        targets: [{
          type: "workflowStepVersion",
          action: "golangci/golangci-lint-action",
          normalize: "majorMinor",
        }],
      },
      {
        source: { type: "githubAction", action: "actions/checkout" },
        targets: [{ type: "workflowActionRef" }],
      },
      {
        source: { type: "githubAction", action: "actions/setup-go" },
        targets: [{ type: "workflowActionRef" }],
      },
      {
        source: {
          type: "githubAction",
          action: "golangci/golangci-lint-action",
        },
        targets: [{ type: "workflowActionRef" }],
      },
    ];
    const result = await runWorkspaceSync(
      "deps",
      `${root}/apps/atomic`,
      undefined,
      deps,
      {
        env: { GOPRIVATE: "github.com/acme/private" },
        syncRules,
      },
    );
    assertEquals(result.ok, true, result.error);
    assertEquals(result.versions.pins[`goModule:${TEMPL_MODULE}`], "v0.3.1118");
    assertEquals(
      result.versions.pins["goProxy:github.com/golangci/golangci-lint/v2"],
      "v2.16.3",
    );
    assertEquals(
      result.versions.pins["githubAction:actions/checkout"],
      "v8",
    );

    for (const app of ["atomic", "bookman"]) {
      const goMod = await Deno.readTextFile(`${root}/apps/${app}/go.mod`);
      assertEquals(goMod.includes("github.com/a-h/templ v0.3.1118"), true);
      const dockerfile = await Deno.readTextFile(
        `${root}/apps/${app}/Dockerfile`,
      );
      assertEquals(dockerfile.includes("templ@v0.3.1118"), true);
      assertEquals(dockerfile.includes("ARG TAILWIND_VERSION=4.2.2"), true);
    }
    for (const name of ["atomic-ci", "bookman-ci"]) {
      const wf = await Deno.readTextFile(
        `${root}/.github/workflows/${name}.yml`,
      );
      assertEquals(wf.includes("TEMPL_VERSION: v0.3.1118"), true);
      assertEquals(wf.includes("version: v2.16"), true);
      assertEquals(wf.includes("actions/checkout@v8"), true);
      assertEquals(wf.includes("actions/setup-go@v6"), true);
      assertEquals(wf.includes("golangci/golangci-lint-action@v10"), true);
    }
    const govuln = await Deno.readTextFile(
      `${root}/.github/workflows/govulncheck.yml`,
    );
    assertEquals(govuln.includes("templ@v0.3.1118"), true);

    const goGet = invocations.find((entry) =>
      entry.line.includes("go get -u all") &&
      entry.line.includes(`/apps/atomic`)
    );
    assertEquals(goGet !== undefined, true);
    assertEquals(goGet?.env, { GOPRIVATE: "github.com/acme/private" });
    assertEquals(
      invocations.some((entry) => entry.line.includes("go work sync")),
      true,
    );
    assertEquals(result.changedFiles.length > 0, true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("goupgrade workspace - bump-workspace aligns go.work, all modules, Dockerfiles, and golangci pin", async () => {
  const root = await makeWorkspace();
  const deps: WorkspaceDeps = {
    run: async (command, args) => {
      if (command === "go" && args.join(" ") === "get go@latest") {
        const path = `${root}/apps/atomic/go.mod`;
        const content = await Deno.readTextFile(path);
        await Deno.writeTextFile(
          path,
          content.replace(/^go\s+\S+/m, "go 1.28.0"),
        );
        return ok(command);
      }
      return ok(command);
    },
    fetchJson: async (url) => {
      if (url.includes("golangci-lint")) return { Version: "v2.17.0" };
      throw new Error(`unexpected fetch: ${url}`);
    },
  };

  try {
    const result = await runWorkspaceSync(
      "go-version",
      `${root}/apps/atomic`,
      "latest",
      deps,
      {
        syncRules: [
          {
            source: { type: "goModule", module: TEMPL_MODULE },
            targets: [
              { type: "goMod" },
              { type: "goInstall", path: TEMPL_INSTALL },
              { type: "workflowEnv", names: ["TEMPL_VERSION"] },
            ],
          },
          {
            source: {
              type: "goProxy",
              module: "github.com/golangci/golangci-lint/v2",
            },
            targets: [{
              type: "workflowStepVersion",
              action: "golangci/golangci-lint-action",
              normalize: "majorMinor",
            }],
          },
        ],
      },
    );
    assertEquals(result.ok, true, result.error);
    assertEquals(result.versions.go, "1.28.0");
    assertEquals(result.versions.pins[`goModule:${TEMPL_MODULE}`], "v0.3.1020");
    assertEquals(
      result.versions.pins["goProxy:github.com/golangci/golangci-lint/v2"],
      "v2.17.0",
    );

    assertEquals(
      (await Deno.readTextFile(`${root}/go.work`)).includes("go 1.28.0"),
      true,
    );
    for (
      const path of [
        `${root}/apps/atomic/go.mod`,
        `${root}/apps/bookman/go.mod`,
        `${root}/pkgs/lib/go.mod`,
      ]
    ) {
      const content = await Deno.readTextFile(path);
      assertEquals(content.includes("go 1.28.0"), true);
      assertEquals(content.includes("go 1.27.5"), false);
    }
    for (const app of ["atomic", "bookman"]) {
      const dockerfile = await Deno.readTextFile(
        `${root}/apps/${app}/Dockerfile`,
      );
      assertEquals(dockerfile.includes("golang:1.28-alpine"), true);
      assertEquals(dockerfile.includes("golang:1.27-alpine"), false);
      const wf = await Deno.readTextFile(
        `${root}/.github/workflows/${app}-ci.yml`,
      );
      assertEquals(wf.includes("version: v2.17"), true);
      assertEquals(wf.includes("templ@v0.3.1020"), false);
    }
    const libDockerfile = await Deno.readTextFile(
      `${root}/pkgs/lib/Dockerfile`,
    );
    assertEquals(libDockerfile.includes("golang:1.28-alpine"), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("goupgrade workspace - omitting syncRules leaves pins untouched", async () => {
  const root = await makeWorkspace();
  const deps: WorkspaceDeps = {
    run: async (command) => ok(command),
    fetchJson: async () => {
      throw new Error("fetch should not be called without syncRules");
    },
  };
  try {
    const result = await runWorkspaceSync(
      "go-version",
      `${root}/apps/atomic`,
      "1.27.5",
      deps,
    );
    assertEquals(result.ok, true, result.error);
    assertEquals(result.versions.pins, {});
    for (const app of ["atomic", "bookman"]) {
      const dockerfile = await Deno.readTextFile(
        `${root}/apps/${app}/Dockerfile`,
      );
      assertEquals(dockerfile.includes("templ@v0.3.1020"), true);
      assertEquals(dockerfile.includes("ARG TAILWIND_VERSION=4.2.2"), true);
    }
    const ci = await Deno.readTextFile(
      `${root}/.github/workflows/atomic-ci.yml`,
    );
    assertEquals(ci.includes("TEMPL_VERSION: v0.3.1020"), true);
    assertEquals(ci.includes("version: v2.15"), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("goupgrade workspace - rejects incompatible source/target pairs before running commands", async () => {
  const root = await makeWorkspace();
  let called = false;
  const deps: WorkspaceDeps = {
    run: async (command) => {
      called = true;
      return ok(command);
    },
    fetchJson: async () => ({ Version: "v1.0.0" }),
  };
  try {
    const result = await runWorkspaceSync(
      "go-version",
      `${root}/apps/atomic`,
      "1.27.5",
      deps,
      {
        syncRules: [{
          source: { type: "goProxy", module: "example.com/tool" },
          targets: [{ type: "workflowActionRef" }],
        }],
      },
    );
    assertEquals(result.ok, false);
    assertEquals(called, false);
    assertEquals(
      result.error?.includes(
        "workflowActionRef target requires a githubAction source",
      ),
      true,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("goupgrade workspace - rejects invalid Go versions without running commands", async () => {
  const root = await makeWorkspace();
  let called = false;
  const deps: WorkspaceDeps = {
    run: async (command) => {
      called = true;
      return ok(command);
    },
    fetchJson: async () => ({}),
  };
  try {
    const result = await runWorkspaceSync(
      "go-version",
      `${root}/apps/atomic`,
      "1.2.3\nrm -rf /",
      deps,
    );
    assertEquals(result.ok, false);
    assertEquals(result.error?.includes("invalid Go version"), true);
    assertEquals(called, false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
