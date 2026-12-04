<!-- SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Contributing to the Puzzle Arena SDK

Pull requests are welcome: fixes and improvements to the docs, the validator, the template, the shared game kit,
the playground and the MCP tools.

**Want to share a game?** Games do not go here. Open a pull request against the
[workshop](https://github.com/MinhOmega/puzzle-arena-workshop) instead (see "Sharing a game" in the README).

## How your pull request lands

This repository is exported from the private Puzzle Arena platform repository, which is the source of truth. The
maintainer does not press "Merge" here. Instead:

1. The maintainer reviews your pull request here, as usual.
2. The maintainer imports its exact head commit into the platform repository. Your change is applied file by file,
   and a check confirms that the next export reproduces your files byte for byte. You stay the commit author there.
3. The platform repository's CI runs and the change ships.
4. The next export to this repository is a merge commit whose second parent is your pull request's head. GitHub then
   shows your pull request as **Merged**, and your commits stay in this repository's history with your name on them.

Two consequences:

- **Do not push to your branch after approval** unless the maintainer asks for it. A new head commit stops the
  landing and needs another review.
- Sometimes the maintainer lands only part of a change, or a squashed version of it, for example when an
  intermediate commit should not stay in public history. Your pull request is then closed with a "Landed in …"
  comment and the `merged` label, and the landed commit names you as its author.

If your GitHub email is private, the landed commits use your GitHub noreply address.

## Sign your commits (DCO)

Every commit must carry a `Signed-off-by` line, which certifies the
[Developer Certificate of Origin](https://developercertificate.org/): you wrote the change, or have the right to
submit it under this repository's licence. Use `git commit -s`. The line uses your commit name and email:

```text
Signed-off-by: Your Name <you@example.com>
```

A DCO check runs on every pull request. To sign commits you already made, run
`git rebase --signoff origin/main`, then `git push --force-with-lease`.

## Scope rules

The import accepts a pull request only if it can map every changed file back to the platform repository. Please:

- Change files that already exist here, or add new **text** files inside an existing exported directory (for example
  `docs/`, `scripts/`, `sdk/template/`, `src/games/_kit/`). New top-level files or directories need a discussion first.
- Keep the two `SPDX-FileCopyrightText` and `SPDX-License-Identifier` lines at the top of every file exactly as they
  are. New source and Markdown files need the same two lines: copy them from a neighbouring file.
- Do not edit generated files: `EXPORT-MANIFEST.json` and `src/shared/game-ids.generated.ts`.
- No binary files, symlinks, submodules or executable bits.
- CI and packaging (`.github/`, `package.json`, `package-lock.json`, `tsconfig.json`, `vite.config.ts`,
  `vitest.config.ts`), licence files (`LICENSE`, `LICENSES/`, `NOTICE`, `REUSE.toml`), `scripts/`, `tools/mcp/` and
  `.claude/skills/` are reviewed line by line, because CI, maintainers or AI coding agents run or read them. Open an
  issue first for anything beyond a small fix there.
- One topic per pull request. Keep your branch up to date with `main` (rebase).
- `npm run ci` must pass.

Contributions are licensed under Apache-2.0, like the rest of this repository (see [LICENSE](LICENSE)).

## Reporting problems

Open an issue with the steps to reproduce, the SDK commit (`git rev-parse HEAD`) and the output of
`npm run game:check -- <dir> --json` if the validator is involved. Report security problems privately through
GitHub's "Report a vulnerability" on the Security tab, not in a public issue.
