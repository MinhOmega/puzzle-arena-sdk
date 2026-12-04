<!-- SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Puzzle Arena SDK

Build minigames for [Puzzle Arena](https://github.com/MinhOmega/puzzle-arena-workshop), the elimination puzzle
tournament: write a game module, play it in the local playground, check it with the same validator the platform
uses, then share it through the **Puzzle Arena Workshop** or package it as a zip.

A game is one folder, `src/games/<namespace>--<game>/`, with six files: `engine.ts` (pure and deterministic rules,
run by both the browser and the server), `meta.ts`, `View.tsx` (React and SVG, using the Astryx design system),
`index.ts`, `DIFFICULTY.md` and `engine.test.ts`. Add `game.json` for the workshop. Games are compiled into the
platform at build time. Nothing is loaded at runtime.

## Quick start

```sh
npm ci
npm run game:new -- acme--river-cross --name "Qua Sông"   # scaffold from sdk/template
npm run game:ids                                         # add the id to GameId
npm run dev                                              # http://localhost:5173/dev/acme--river-cross
npm run game:check -- src/games/acme--river-cross        # full validator (rules, types, tests, sandboxed runtime, sizes)
```

Read **[docs/GAME-SDK.md](docs/GAME-SDK.md)** first. It covers the contract, the difficulty dial, design rules,
Vietnamese copy, the validator rule list and the submission flow. Then read [docs/DIFFICULTY.md](docs/DIFFICULTY.md).
`sdk/template/` ("Về Chỗ") is a complete example that passes every rule.

## Commands

| command | what it does |
|---|---|
| `npm run game:new -- <id> --name "<Tên>"` | scaffold a module from the template |
| `npm run dev` | playground: `/dev/<id>`, with `?difficulty=`, `?level=`, `?seed=`, `?ro=1` and `?phone=1` |
| `npm run game:check -- <dir> [--quick] [--json]` | validator: static rules, tsc, module tests, sandboxed runtime checks, bundle sizes |
| `npm run game:pack -- <dir> --author "Tên <email>"` | zip + manifest for a private hand-over |
| `npm run game:install -- <id>@<v> --registry github:MinhOmega/puzzle-arena-workshop` | install an approved workshop game, verified against its pinned hash |
| `npm run game:update -- <id>` / `npm run game:verify` | review the diff to the next approved version / re-hash installed games against `games.lock.json` |
| `npm run ci` | what CI runs |

`tools/mcp/` is an MCP server that gives AI coding agents the same tools (contract, design tokens, scaffold,
validate, preview, package). `.claude/skills/puzzle-arena-game/` is the matching skill. See
[tools/mcp/README.md](tools/mcp/README.md).

## Sharing a game

Open a pull request against the [workshop](https://github.com/MinhOmega/puzzle-arena-workshop) that adds only
`games/<id>/`. CI runs this validator. A reviewer reads the code, and after merge an approver pins the version
(commit SHA and tree hash). Deployments install it with `game:install`. Games must use an OSI-approved licence
declared in `game.json`.

## Licence

Apache-2.0: [LICENSE](LICENSE), [NOTICE](NOTICE). The word-list data in `src/games/_kit/words/data/` is derived
from third-party sources and keeps their licences (CC BY 4.0, SCOWL, MIT); see NOTICE and
`src/games/_kit/words/THIRD-PARTY-NOTICES.txt`. Per-file details are in [REUSE.toml](REUSE.toml). A game you start
from `sdk/template/` keeps the template's Apache-2.0 headers. Add your own copyright line and declare your game's
licence (any OSI-approved one) in `game.json`.

## Contributing

Pull requests are welcome. Read **[CONTRIBUTING.md](CONTRIBUTING.md)** first: commits need a DCO sign-off
(`git commit -s`), and the scope rules say which files a pull request can change.

This repository is exported from the Puzzle Arena platform repository by its `scripts/sdk-export.ts`, and
`EXPORT-MANIFEST.json` lists every file with its hash. The maintainer lands your pull request through that
repository. It then shows as Merged here, and your commits keep their authorship.
