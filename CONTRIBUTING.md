# Contributing to Codara Studio

Thanks for wanting to make Codara Studio better. This page gets you from a
fresh clone to a merged pull request. The rules here apply to people and AI
coding agents alike. Agents also follow [AGENTS.md](./AGENTS.md).

**Who is behind it.** Codara, a small company, maintains Studio;
[@Ed3scombe3s](https://github.com/Ed3scombe3s) and
[@Jorgeherrero10](https://github.com/Jorgeherrero10) review the pull requests.
There is no fixed reply time: if you have heard nothing after a week, leave a
comment to remind us.

**Where help is most welcome.** Issues labelled
[good first issue](https://github.com/Codara-Solutions/codara-studio/labels/good%20first%20issue)
are small and clear. Bug reports and fixes from Windows are valuable too,
because CI does not test it.

**For anything big, open an issue first**, so we can agree on the approach
before you spend time on it. Small fixes can go straight to a pull request.

## 1. Set up

You need:

- **Node 22.22.2 or newer** (on Node 24, 24.15 or newer; Node 23 and 25 are not
  supported). `node-gyp` needs it to build the native modules. `.nvmrc` pins the
  version CI uses.
- **A C++ toolchain.** `npm install` builds the native modules
  (`node-pty`, `sodium-native`) for Electron.
- **Python 3.8 or newer.** The Claude Code hook script needs it.
- **gitleaks** (optional). With it, the pre-commit hook stops a secret before
  it leaves your computer: `brew install gitleaks`,
  `winget install Gitleaks.Gitleaks`, or a binary from
  [its releases](https://github.com/gitleaks/gitleaks/releases) on Linux.
  Without it you can still commit; GitHub scans every pull request.

Then:

```sh
npm install     # also installs the git hooks and patches the bundled Pi sign-in page
npm run dev     # starts the app with hot reload
```

After a `git pull`, `npm run dev` and `npm run build` first install the packages
the new code needs.

CI tests every pull request into `main` and every push to it on macOS
(`ci.yml`: typechecks, build, every unit suite, split across four runners; a
merge whose pull request passed on the same tree is not repeated) and on Linux, headless under
Xvfb (`ci-linux.yml`: build, every unit suite and an e2e smoke set).
`budgets.yml` checks bundle sizes and reports startup time and memory on the
same events. The app also packages for Windows (`npm run package:win`), but CI
does not test it.

**Your real data is safe.** `npm run dev` keeps its settings, workspaces and
logins in `~/.codarastudio-dev`, so it starts empty and runs next to an
installed Codara Studio without touching its data. Delete that folder to start
fresh. To run a dev build on your real `~/.codarastudio`, use
`npm run dev -- --real-data`, or put `CODARA_DEV_REAL_DATA=1` in `.env.local`
to make that the default for your checkout. Only one Studio can use a data
folder at a time.

**Try another version.** `npm run dev -- --switch` lists the other checkouts
of the repository and starts the one you pick as a second Studio, next to the
one you have open. `npm run dev -- --switch 714` does the same for a pull
request, and `-- --switch some-branch` for a branch. It runs that version's
code, so only pick one you trust. The second Studio keeps its own settings and
data in `~/.codarastudio-test`; delete that folder to start fresh, then run
`git worktree prune`. Add `--replace` to work in that version with your real
workspaces: it closes the open Studio, copies its data to
`~/.codarastudio-test/backups`, and starts the other version on it. Run that
one in a terminal outside Studio.

## 2. Find your way around

Read these first, in this order:

1. [docs/codebase-tour.md](./docs/codebase-tour.md): where things are, the
   main flows traced through real files, and a "where do I start" table.
2. [docs/architecture.md](./docs/architecture.md): how the parts fit and why.
3. [docs/glossary.md](./docs/glossary.md): what run, step, worker and
   account mean in this code.
4. [scripts/README.md](./scripts/README.md): how the tests work and which
   suites cover what.

## 3. Make the change

- **Branch from `main`.** Keep one logical change per pull request: a fix
  and a refactor are two pull requests.
- **Match the code around you**: naming, idiom, how dense the comments are.
  Comments explain constraints the code cannot show (why this order, what a
  guard protects). They do not narrate the next line.
- **No em dashes** in new code, comments, docs or commit messages. Older
  files still contain some. Leave those alone unless you are rewriting that
  line anyway.
- **Keep the legacy names** that other programs depend on: the `SPARK_*`
  environment variables and the `spark-*.json` files. Renaming one needs an
  alias and a migration.
- **Add or update a test.** Unit suites are plain Node scripts in `scripts/`
  that `npm test` finds by name. [scripts/README.md](./scripts/README.md)
  explains how to write one. A flow that needs the real app goes in a
  Playwright spec in `tests/e2e/`.

## 4. Check it

Before you push:

```sh
npm run typecheck           # node, web, e2e and pi-cora projects; CI runs all four
npm test -- <regex>         # the suites for the area you touched
```

For example, `npm test -- direct-worker` covers direct Cora turns and
`npm test -- terminal-agent-notify` covers the terminal notifier. `npm test`
with no filter runs everything and takes a while. If your change is visible
in the app, try it in `npm run dev`. `npm run test:e2e` builds the app and
runs the Playwright specs.

If your change adds code the window loads at startup, also run
`npm run build && node scripts/check-bundle-budgets.cjs`: CI fails a pull
request into `main` that grows a bundle past its budget
([scripts/README.md](./scripts/README.md) says how to change one).

Suites that need real subscriptions or the network are the `smoke:*`
scripts. They are not part of `npm test` and you do not need them for a
normal change.

## 5. Commit

- Use a conventional prefix and an imperative subject:
  `feat(scope): ...`, `fix(scope): ...`, `docs: ...`, `refactor(scope): ...`,
  `test(scope): ...`. The body explains why, not what.
- The subjects decide the release version: a breaking change carries `!`
  or a `BREAKING CHANGE:` footer and bumps the major; a `Release: minor`
  trailer marks a milestone; everything else bumps the patch. Still use
  `feat:` for features and `fix:` for fixes: `CHANGELOG.md` is built from
  those subjects.
- Do not start a subject with `release:`. That prefix is reserved for the
  version-bump commits the manual release script creates.
- Never commit secrets. `.env.releases` is untracked and must stay that way.
  See "Secrets" below.

### Secrets

gitleaks scans twice, with the same `.gitleaks.toml`: the pre-commit hook
scans what you stage if gitleaks is installed, and the `Gitleaks` workflow scans every commit a pull
request adds. Tests often need values that look like real keys. Make them
obviously fake so neither scan stops you:

- Put them in a fixture path: `tests/`, `fixtures/`, `__mocks__/`, or a unit
  suite directly in `scripts/` (`scripts/test-*.cjs`, `scripts/test-*.mjs`).
- Anywhere else, put `FAKE_` (capitals) on the same line, in the value or the
  name: `const FAKE_GITHUB_TOKEN = "ghp_..."` or `"sk-ant-api03-FAKE_0123..."`.
- Placeholders such as `YOUR_API_KEY`, `CHANGE_ME` or `<token>` are allowed
  everywhere.

If the scan flags a real secret, take it out of the history (not just the
latest commit) and rotate it. Do not widen the allowlist to make a finding go
away. The workflow takes `.gitleaks.toml` and `.gitleaksignore` from the base
branch and ignores inline `gitleaks:allow` comments, so a pull request cannot
allowlist its own finding anyway.

## 6. Open a pull request

- Open it against `main` and fill in the template: what changed and why,
  how you tested it, anything the reviewer should know. Add screenshots for
  UI changes.
- CI runs the four typechecks, a build and every unit suite on macOS
  (`.github/workflows/ci.yml`), the build, every unit suite and an e2e smoke
  set on Linux (`ci-linux.yml`), and the bundle budgets (`budgets.yml`).
  Keep them green. On a draft pull request these three skip their jobs:
  push to a draft freely and mark it ready when the work is done, which
  starts them. A newer push cancels the older run. `Gitleaks` and
  `PR hygiene` run on drafts too.
- Keep it small. `PR hygiene` (`scripts/check-pr-hygiene.cjs`) counts the
  added and deleted lines, leaving out lockfiles and `docs/`, and warns above
  800. Above 2,000 a comment also suggests splitting it. Size never blocks a
  merge. Split big work behind a flag where you can.
- Branch from the branch you merge into. `PR hygiene` fails when your
  branch carries pull requests that are already merged (squash commits
  ending in `(#123)`), and prints the `git rebase --onto` that removes them.
- A maintainer must approve the pull request before it merges.
  `.github/CODEOWNERS` requests the reviewers automatically.
- You do not release anything yourself. A nightly workflow ships everything
  merged into `main` since the last release, which is why nothing should
  reach `main` without review. [docs/releasing.md](./docs/releasing.md)
  describes the pipeline.

Found a security problem? Do not open an issue. Follow
[SECURITY.md](./SECURITY.md).

## Dependency policy

The agent runtime (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`,
`pi-web-search`, `@modelcontextprotocol/sdk`) and Electron are pinned to
exact versions on purpose. Bump them in a dedicated pull request that runs
the Pi suites (`npm test -- pi-`) and the OAuth branding check
(`npm test -- pi-oauth-branding`).

## Licensing of contributions

By opening a pull request you agree that your contribution is licensed under
the repository's [LICENSE](./LICENSE) (MIT) and may be distributed under it.
