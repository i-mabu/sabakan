# Contributing Guide

[English](CONTRIBUTING.md) | [日本語](CONTRIBUTING.ja.md)

## Development environment

- [Bun](https://bun.sh) 1.4 series (needed to build and test; not at runtime)
- Linux (x86_64 assumed; tests also run on other platforms)

```bash
bun run install:all   # install dependencies for both packages
bun run verify        # check-public + typecheck + test + build
```

You can also work on each package individually.

```bash
cd packages/portal    # or packages/guard
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

## Rules for changes

- **Do not break the safe defaults**: keep dangerous features and
  actions opt-in, and explain the reason for any change that enables
  something by default.
- **No personal infrastructure information**: never write real
  hostnames, real IPs, tailnet names, real webhook URLs, or real
  process names in code, tests, docs, or example configs. Use fictional
  values such as `host-a` / `example.com`. `bun run check-public`
  checks for leaks (also run in CI).
- **Never commit secrets**: keep the design where webhook URLs, tokens,
  and keys are passed only via environment variables or permissioned
  files. CI also runs gitleaks.
- When changing the config format or state file format (guard's
  `state.json` / `events.jsonl`), keep backward compatibility or add
  migration steps to the docs. Portal only displays guard state
  read-only (actions are guard's responsibility).
- Add tests for your change and append to the relevant package's
  `CHANGELOG.md`.

## Commit messages

Write them in English [Conventional Commits](https://www.conventionalcommits.org/) format.

```text
feat(portal): add disk usage breakdown page
fix(guard): parse ss output without State column
docs: document sabakan rename migration
```

Keep the subject within 72 characters. Write What / Why in English in the body.

## Releases

See [docs/release.md](docs/release.md).

## Issues and pull requests

- Create one issue per small topic. Split large work into small topics,
  open an issue for each, and link the child issues from the parent issue,
  which keeps only the overall picture.
- As work progresses, add memo comments to the issue at each milestone:
  progress, decisions and their reasons, verification results, and
  remaining work. Before closing an issue, comment the outcome (commits,
  tests/CI, anything unverified) so the issue alone tells the story.
- Use the issue templates (bug report / feature request / task).
  Labels: type `bug` / `enhancement` / `task` / `documentation`,
  priority `priority: high` / `priority: low`,
  state `blocked` / `needs decision`.
- Keep pull requests small and scoped to one issue; link it with
  `Closes #<number>`. Write verification results in the pull request
  and merge only with CI green.
- Commit messages are in English
  [Conventional Commits](https://www.conventionalcommits.org/) format
  and commits are GPG-signed.
- Never write secrets or personal information in issues or pull
  requests; mask them first.

## Dependency updates

- Direct dependencies are declared in `package.json` and transitive ones are
  pinned in `bun.lock` (packages/portal and packages/guard). Install with `bun install --frozen-lockfile` (lockfile-exact);
  do not proceed after rewriting the lockfile.
- Updates arrive as Dependabot PRs (weekly; minor/patch grouped, major
  separate, GitHub Actions included). Merge only when CI (build and
  `bun audit`) is green. Review major updates for impact before merging.
- To update manually, change `package.json` and `bun.lock` (packages/portal and packages/guard) in the
  same change and pass `bun install --frozen-lockfile`
  and `bun audit`.
- Audit exclusions are allowed one at a time, only when no fixed version
  exists, with the reason and confirmation date recorded. Remove the
  exclusion and upgrade once a fix is released.
- To roll back, revert the update commit so the declaration and lockfile
  return together. Never revert only one of them.
