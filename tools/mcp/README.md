<!-- SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# puzzle-arena-sdk (MCP server)

Dev-only MCP server for designers and AI agents that build Puzzle Arena game modules. It runs locally over
stdio and wraps the repo's SDK scripts. It does not load anything into the platform at runtime and never touches
the network.

| tool | what it does |
|---|---|
| `get_contract` | the contract (`src/shared/game-contract.ts`), the SDK guide (`docs/GAME-SDK.md`), the difficulty dial and rules |
| `get_design_tokens` | Astryx tokens a board may use, the piece palette + colour-blind symbols, the design rules |
| `scaffold_game {id, name, out?}` | copy `sdk/template` to `src/games/<id>` (or `out`) with your id and Vietnamese name |
| `validate_game {path, quick?, strict?, tests?}` | run `scripts/game-check.ts --json`: a summary plus the full structured report |
| `preview_game {path, port?}` | how to open the module in the `/dev/<id>` playground (command, URL, query parameters) |
| `package_game {path, author, outDir?, force?}` | quick check, then `<id>-v<version>.zip` with `manifest.json` (id, version, author, hash) |

Paths are relative to the repo root (absolute paths work too).

## Setup

Requirements: Node ≥ 22.18 (runs TypeScript directly) and a Puzzle Arena checkout with `npm ci` done at its root.
The validator uses the repo's vite, zod and typescript.

```sh
cd tools/mcp
npm install            # own package.json: the root dependencies stay untouched
npm test               # starts the server over stdio and calls every tool
```

## Add it to Claude Code

From the repo root (use the absolute path of your checkout):

```sh
claude mcp add puzzle-arena-sdk -- node "$PWD/tools/mcp/server.ts"
```

Options:
- `--scope project` writes `.mcp.json` in the repo, to share the setup with the team;
- `-e PUZZLE_ARENA_REPO=/path/to/checkout` if the server file lives outside the checkout.

Check with `claude mcp list`. Then ask Claude, e.g. "Build a new Puzzle Arena game with the puzzle-arena-sdk tools
and the puzzle-arena-game skill".

Other MCP clients: command `node`, args `["<repo>/tools/mcp/server.ts"]`, transport stdio.

## Notes

- `validate_game` without `quick` runs the full validator, including your `engine.test.ts`, which is not
  sandboxed. It can take a few minutes for heavy games: set a generous tool timeout in your client.
- The validator's runtime checks run in a sandboxed child process (read-only, no eval, empty env). It is a
  quality gate, not a security boundary: the Puzzle Arena admin reviews every submission.
- The skill `.claude/skills/puzzle-arena-game/SKILL.md` describes the end-to-end workflow these tools support.
