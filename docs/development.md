# Development

Install [Vite+](https://viteplus.dev) and use `vp` for every install, script and binary (`vp install`, `vp run <script>`, `vp exec <bin>`). It runs Node.js 26 and the pnpm version in `package.json`, selected from `.node-version` and `packageManager`. The application runs on Bun, which `vp install` installs from the `bun` package: the production server, the single executable, the container and the test suites. The Vite toolchain, including the development server, runs on Node.js. Bare `vp build`, `vp test` and `vp check` are Vite+ built-ins, not this repository's scripts. `vp install` runs `vp config`, which installs a pre-commit hook that formats staged TypeScript, JavaScript and CSS with `vp fmt` (`vp staged`, configured in `vite.config.ts`); `vp hooks disable` turns it off for one clone and `VP_GIT_HOOKS=0` skips installing it. The [documentation index](README.md) separates contributor references from operator runbooks. For a persistent installation, use [local operation](local-operation.md); development task storage is disposable and has separate keys.

## Local development

Use an owned source branch and worktree; never edit a shared main checkout. Parallel tasks need separate writable checkouts and runtime resources.

`vp run dev` starts Vite with `apps/web/.env`, honouring `PORT` (default 4310) and `HOST` (default `127.0.0.1`); keep that file's `BETTER_AUTH_URL` equal to the URL you open. Use `vp run bootstrap you@example.com` to create an invitation when needed. Never commit generated dotenv, keys, logs, database files or personal data.

## Validation

Run [the local CI gates](ci.md) before integration, independently of settle/removal. For a leaf source change, use `vp exec vitest related <changed-source-files> --run`; empty selections are not validation. Full HTTP acceptance owns a disposable production fixture and needs neither a dev server nor provider credentials; see [verification](verification.md). UI changes also follow [design](design.md).
