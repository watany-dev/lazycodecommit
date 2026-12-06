# End-to-end scenarios

`bun run test:e2e` (after `bun run build`) drives the built `dist/cli.mjs` the
way a person does: on a pseudo-terminal, key by key, reading the screen, against
a stand-in CodeCommit. Each scenario ends by asking CodeCommit what lazycc did:
the comment's exact text and line, who approved, whether the PR merged, which
branches are left.

The unit tests render components with ink-testing-library, which hands each key
over synchronously at a fixed width. What they cannot see is what this suite is
for: keys arriving in bursts or split across reads, the real stdin and render
timing, resizes, escapes reaching a terminal, and the bundle itself.

## How it works

| Piece | What it does |
| --- | --- |
| `e2e/harness/ptyrelay.py` | Runs lazycc on a pty (Python's `pty`, Linux and macOS). One write from the test is one write to the terminal, so a burst stays a burst. A line on fd 3 resizes the terminal (lazycc gets `SIGWINCH`) |
| `e2e/harness/tty.ts` | Feeds the output to xterm.js (`@xterm/headless`), so `screen()` is what a person would see after every cursor move and erase. `waitFor`, `press`, `write`, `moveTo`, `resize`, `wrappedRows`, window titles. A failed wait prints the screen |
| `e2e/harness/world.ts` | One world per test: `scripts/realcheck/mock-server.mjs` (the stand-in CodeCommit, backed by bare git repositories), config and state in a temporary directory, git whose `https` transport serves the stand-in's repositories while origin keeps its CodeCommit URL. Seeds repositories, commits, PRs and approval rules through the SDK, as either of two callers (`ME`, `COLLEAGUE`), and reads results back |

Nothing reaches AWS, `~/.aws`, `~/.config/lazycc` or git's global config.

## What it covers

| File | Scenarios |
| --- | --- |
| `review.e2e.test.ts` | Inline comment on the right line, reply, reaction, approve, squash merge; close after confirming (and not on cancel); a source that moved refuses to merge with the guidance; a long burst of mixed text (Japanese, emoji with a modifier, a combining mark) posts exactly; a character split byte by byte across reads; Enter typed ahead in the same read as the text posts; a bracketed paste stays in the box; Ctrl+C from a text box; drafts kept across quitting, posted once each, in order |
| `home.e2e.test.ts` | Awaiting my approval vs my PRs, unread mark cleared by opening; an approved PR leaves "awaiting"; `R` shows PRs opened and closed elsewhere, and keeps the cursor on its PR (#136); `/` filter; `w` in the picker rewrites the config's `repos` |
| `branches.e2e.test.ts` | PR state per branch; `d` deletes on CodeCommit only after confirming; refuses the default branch and a branch with an open PR; `Space` switches the clone; `Enter` opens the PR; `o` runs `pr create` and opens the new PR |
| `browse.e2e.test.ts` | Folders, files and back; `b` to another branch; scrolling a long file; a missing path |
| `terminal.e2e.test.ts` | Resizing; the review screen within 80x24; escapes in titles, descriptions, file names and commit messages never reach the terminal (no retitle, clear or cursor move); credential and network errors before the first screen; the cursor and synchronized output restored on `q` and Ctrl+C; plain output off a terminal |

A known bug is pinned by a scenario named "a known bug (#issue)" that asserts
today's wrong behavior: it fails once the bug is fixed, and the fix rewrites it
to assert the right one. Now: #140 (no redraw on resize until a key).

## Writing a scenario

- Wait for what a person would wait for (`await t.waitFor("New Comment:")`)
  before typing. `t.write()` sends bytes in one write; `t.press()` sends each
  key in its own and waits for the screen to settle.
- Check the outcome on CodeCommit (`w.comments`, `w.approvers`, `w.pull`,
  `w.tip`), not only on the screen.
- Rows created within the same second have no fixed order: move to a row with
  `t.moveTo(name)`.
- The stand-in answers from the test's own process, so run lazycc with
  `t = w.open(...)` or `await w.run(...)`, never a synchronous spawn.
- `E2E_CLI=/path/to/cli.mjs` runs another build (a branch's, an installed
  package's); `E2E_WAIT_MS` raises the wait timeout on a slow machine.

The stand-in answers the way lazycc assumes CodeCommit does; where real
CodeCommit differs is for [realcheck](real-aws-check.md) to find.
