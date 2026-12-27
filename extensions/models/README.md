# @dismal_swamper/goupgrade

Upgrades Go projects: bumps the Go toolchain version in `go.mod` via
`go get go@<version>`, updates all module dependencies via
`go get -u all`, and syncs the `Dockerfile`'s `golang` base image tag with the
go directive. Each method records what changed — the previous and new Go
versions, the full per-module require diff, or the Dockerfile tag sync —
before reporting success or failure.

This extension shells out to the `go` and `git` CLIs (via `Deno.Command`):
`go` for `go get`, `go work sync`, and `go mod tidy`, and `git` for
`git ls-remote` when resolving GitHub Action versions. Both must be available
on `PATH`.

## Installation

```sh
swamp extension install @dismal_swamper/goupgrade
```

## Usage

Create a model definition, optionally pointing it at the Go project with the
`workingDirectory` global argument (defaults to the current working directory):

```bash
swamp model create @dismal_swamper/goupgrade my-go-upgrade \
  --global-arg workingDirectory=/Users/sam/code/my-project
```

Bump the Go toolchain version:

```bash
swamp model method run my-go-upgrade bump --input version=1.26.6
```

The `bump` method accepts a plain version (`1.26.6`), a `go`-prefixed version
(`go1.26.6`), or `latest`. Update all module dependencies to their latest minor
or patch releases:

```bash
swamp model method run my-go-upgrade update
```

After a `bump`, sync the `Dockerfile`'s `golang` base image tags with the go
directive in `go.mod`:

```bash
swamp model method run my-go-upgrade sync-dockerfile
```

`sync-dockerfile` rewrites every `golang:<version>` base image tag to the
go directive's major.minor form (e.g. `go 1.27.3` turns
`golang:1.26-alpine` into `golang:1.27-alpine`), is a no-op when the
Dockerfile is already in sync, and fails when no `golang` base image is
present.

### Workspace-aware methods

When the project is inside a Go workspace (`go.work`), two additional methods
align the whole workspace:

- `update-workspace` — run `go get -u all` for the model's
  `workingDirectory`, then `go work sync` and `go mod tidy` for every workspace
  module, and apply the configured `syncRules`.
- `bump-workspace` (`--input version=latest`) — bump Go in the model's
  `workingDirectory`, align `go.work`, every workspace module's `go` directive
  and all Dockerfile `golang` image tags, and apply the configured `syncRules`.

Both methods accept:

- `env` — optional map of extra environment variables passed to the `go`
  commands, e.g. `{"GOPRIVATE": "github.com/acme"}` for private modules.
- `syncRules` — optional list of `{ source, targets }` rules that resolve a
  version and rewrite pinned references in the repo:

  Sources:
  - `{ "type": "goModule", "module": "..." }` — highest matching version found
    in workspace `go.mod` files
  - `{ "type": "goProxy", "module": "..." }` — latest version from
    `proxy.golang.org`
  - `{ "type": "githubAction", "action": "owner/repo" }` — latest release tag
    for a GitHub Action

  Targets:
  - `{ "type": "goMod" }` — align the module's version across workspace `go.mod`
    files (requires `goModule` source)
  - `{ "type": "goInstall", "path": "...", "scope": "all|dockerfiles|workflows" }`
    — rewrite `<path>@v...` pins in Dockerfiles/workflows
  - `{ "type": "workflowEnv", "names": ["..."] }` — rewrite named env values in
    `.github/workflows/*`
  - `{ "type": "dockerfileArg", "name": "..." }` — rewrite `ARG <name>=...` in
    Dockerfiles
  - `{ "type": "workflowStepVersion", "action": "...", "key": "version", "normalize": "exact|majorMinor" }`
    — rewrite the input under a matching `uses:` step in workflows
  - `{ "type": "workflowActionRef" }` — update `uses: <action>@vN` to the
    resolved action version (requires `githubAction` source)

Example:

```bash
swamp model method run my-go-upgrade update-workspace \
  --input 'env:json={"GOPRIVATE":"github.com/acme"}' \
  --input 'syncRules:json=[{"source":{"type":"goModule","module":"github.com/a-h/templ"},"targets":[{"type":"goMod"},{"type":"goInstall","path":"github.com/a-h/templ/cmd/templ"},{"type":"workflowEnv","names":["TEMPL_VERSION"]}]}]'

swamp model method run my-go-upgrade bump-workspace \
  --input version=latest \
  --input 'env:json={"GOPRIVATE":"github.com/acme"}'
```

Both record their steps, resolved versions under `versions.pins`, and changed
files in the `workspace-sync` resource.

On any failure, a failure record is written to the corresponding resource
before the method throws, so the exact command, exit code, and stderr are
captured in the data model.

## Output

The `result` resource (`bump`) has `previousVersion`, `newVersion`, `command`,
`exitCode`, and `success` fields. The `update` resource (`update`) has
`command`, `exitCode`, `success`, and `changedModules` — one entry per changed
module with `module`, `previousVersion`, and `newVersion`, sorted by module
path. The `dockerfile-sync` resource (`sync-dockerfile`) has `goVersion`,
`syncedTo`, `previousVersions`, `changed`, and `success` fields.
