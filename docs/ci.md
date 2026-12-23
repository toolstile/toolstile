# Continuous integration

The workflow sets up Vite+ with `voidzero-dev/setup-vp` (Node.js 26.13.1 for the toolchain, pnpm 11.20.0 from `packageManager`; `vp install` installs Bun 1.4.5, the runtime, from the `bun` package) and runs on an ephemeral Blacksmith Ubuntu 24.04 runner (4 vCPU) for pushes to main and pull requests against main. Pull-request runs use the `pull_request` event: read-only token, no secrets, and a newer push to the same pull request cancels the older run. Workflows from outside contributors wait for maintainer approval; each push to main runs on its own. It installs the frozen lockfile, checks dependencies/secrets, lint and types, builds the application, then runs the complete disposable PostgreSQL production HTTP suite on Bun: migrations, the production server and Vitest. While the gateway still supports Node.js, the same suite runs a second time on Node.js (`node scripts/test-postgres.mjs`), so both outbound transports stay covered. Fresh competing migrations and repeated application run before the nonempty suite. Failed, skipped and todo tests reject acceptance. PGlite lifecycle, backup/restore and standalone production-output regressions are part of that suite. Pull requests run only this `checks` job, the one required to merge. On pushes to main that pass it, the workflow also builds the edge executables and publishes them (see [releases](#releases)). The executable workflow (`.github/workflows/executable.yml`) cross-compiles all three executables with Bun on one Linux x64 runner, embedding Bun runtimes downloaded from npm only after they match the integrity hashes in `pnpm-lock.yaml`, then runs `test:binary` on Blacksmith runners for Linux x64, Linux arm64 and macOS 15 arm64 (`blacksmith-6vcpu-macos-15`), each against its own platform's published `.br` file with an empty environment: init, the printed one-time setup link and its operator account, foreign `Host` refusal, invitation, sign-up and sign-in, embedded assets, MCP authentication, operator, clean shutdown, backup and restore, and that `.env` and `bunfig.toml` in the working directory are ignored.

Run locally before integrating runtime changes:

```sh
vp run security:check
vp run lint
vp run check
vp run build
vp run test:local
vp run build:binary
vp run test:binary
```

`test:local` runs `scripts/test-postgres.mjs`, which owns a Docker PostgreSQL fixture. No development server or provider credentials are required. Ctrl-C stops the run and still removes the fixture container. A bare `vp run test` is not a substitute: it skips the database/HTTP suites and ends with an `INCOMPLETE` summary naming the skipped count and this command, while `test:local` fails on any skip. Container packaging also has an explicit local acceptance command:

```sh
docker build -t toolstile:local .
TOOLSTILE_TEST_IMAGE=toolstile:local node scripts/test-container.mjs
kubectl kustomize deploy/kubernetes
```

Container acceptance owns an isolated Compose project and disposable database volume and removes only those resources. It exercises the final image; it does not publish it. Kubernetes live acceptance requires a disposable operator-owned cluster and is recorded separately from rendering. CI does not provision a cluster, deploy or publish packages or images.

## Releases

Releases publish only the single executables, as GitHub releases. There are two channels:

- **Edge:** every push to main that passes `checks` rebuilds the executables with version `<package.json version>-edge.<short sha>` and replaces the `edge` pre-release, moving its tag to that commit. Install it with `npx toolstile server install --release edge`. Publishes run one at a time, and a run whose commit is no longer the tip of main publishes nothing, so edge never moves backwards.
- **Latest:** pushing a `v*` tag runs `.github/workflows/release.yml`. It fails unless the tag is `v` followed by the root `package.json` version, builds the executables with that version, and publishes the release with generated notes, marked latest. `npx toolstile server` downloads from `releases/latest/download/` by default. To release, raise the version in a pull request, merge it, then push the matching tag from main.

Both channels build from the exact commit with the same runners and pins, run `test:binary` on each platform (which also checks that `toolstile-server version` prints the version), record a GitHub build provenance attestation for each `.br` file only after every platform passed, and publish six files: `toolstile-server-darwin-arm64`, `toolstile-server-linux-arm64` and `toolstile-server-linux-x64`, each as `.br` (Brotli) and `.sha256` (`<hex digest>  <executable name>`, the digest of the decompressed executable). Build and test jobs have read-only contents permission and the attestation job adds the OIDC and attestation permissions; only the publishing jobs can write contents. No npm packages or container images are published.

Any advisory fails the dependency audit unless an entry in `security-exceptions.json` accepts it: the entry names the advisory, package and installed version, every install path ends in one of its listed parents, and it states a reason and an expiry date. An expired or unexplained entry fails the audit. Drizzle Kit's legacy esbuild-kit loader is pinned to the patched esbuild 0.25.12 through a workspace override. Secret findings print redacted rule/path metadata only.
