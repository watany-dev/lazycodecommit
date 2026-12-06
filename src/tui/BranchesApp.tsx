import { Box, Text, type TextProps, useApp } from "ink";
import { useEffect, useState } from "react";
import stringWidth from "string-width";
import {
  type BranchActions,
  type BranchRow,
  type BranchTable,
  rulesSummary,
  STATE_LABEL,
  targetLabel,
} from "../core/branch.js";
import type { ReviewService } from "../core/review.js";
import { printable } from "../core/text.js";
import { FilterLine, useFilter, windowStart } from "./components/FilterLine.js";
import { HelpMenu, type HelpSection, useHelp } from "./components/Help.js";
import { useKeys } from "./hooks/useKeys.js";
import { useQuit } from "./hooks/useQuit.js";
import { useTerminalSize } from "./hooks/useTerminalSize.js";
import { isBottom, isTop } from "./listKeys.js";
import { App as ReviewApp } from "./ReviewApp.js";
import { type TopSwitch, topSwitch } from "./top.js";
import { formatRelativeDate } from "./utils/formatDate.js";
import { formatErrorMessage, screenErrorText } from "./utils/formatError.js";
import { wrappedRows } from "./utils/wrappedRows.js";

/** How the screen opens: on the table, on a PR just created, or with a note from a failed create. */
export type BranchesStart =
  | { readonly reviewPullRequestId: string }
  | { readonly message: string }
  | null;

interface Props {
  actions: BranchActions;
  service: ReviewService;
  start: BranchesStart;
  /** Leaves the TUI so the caller can create a PR from `head` in the plain terminal. */
  onCreate: (head: string) => void;
  /** 1 / 3 / r: leave for home, browse, or the repository picker. */
  onSwitch?: (s: TopSwitch) => void;
}

type Note = { readonly text: string; readonly error?: boolean };

/** The title, the filter line and the blank line above the bottom line. */
const CHROME_LINES = 3;

export function BranchesApp({ actions, service, start, onCreate, onSwitch }: Props) {
  const { exit } = useApp();
  const quit = useQuit();
  const terminal = useTerminalSize();
  const [table, setTable] = useState<BranchTable | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const filterBox = useFilter();
  const { filter } = filterBox;
  const [confirmDelete, setConfirmDelete] = useState<BranchRow | null>(null);
  const [busy, setBusy] = useState(false);
  const help = useHelp();
  const [note, setNote] = useState<Note | null>(
    start && "message" in start ? { text: start.message, error: true } : null,
  );
  const [reviewing, setReviewing] = useState<string | null>(
    start && "reviewPullRequestId" in start ? start.reviewPullRequestId : null,
  );

  async function load(fetch: boolean) {
    setLoading(true);
    setLoadError(null);
    try {
      setTable(await actions.load({ fetch }));
    } catch (err) {
      setLoadError(formatErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  async function act(run: () => Promise<void>, done: string) {
    setBusy(true);
    try {
      await run();
      setNote({ text: done });
      await load(false);
    } catch (err) {
      setNote({ text: screenErrorText(err), error: true });
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void load(false);
  }, []);

  const rows = (table?.rows ?? []).filter((r) =>
    r.name.toLowerCase().includes(filter.toLowerCase()),
  );
  // The table can shrink under the cursor (a delete, a filter).
  const index = Math.max(Math.min(cursor, rows.length - 1), 0);
  const selected = rows[index];

  useKeys(
    (input, key) => {
      if (confirmDelete) {
        const row = confirmDelete;
        setConfirmDelete(null);
        if (input === "y" || key.return)
          void act(() => actions.deleteBranch(row), `Deleted origin/${row.name}.`);
        return;
      }
      if (filterBox.handleKey(key)) return;
      if (busy) return;
      if (input === "q") {
        quit();
        return;
      }
      if (input === "?") {
        help.show();
        return;
      }
      const top = onSwitch && topSwitch(input, key, "branches");
      if (top) {
        onSwitch?.(top);
        exit();
        return;
      }
      // Rows are stale until the reload lands, and a second load could finish first.
      if (loading) return;
      if (input === "R") {
        setNote(null);
        void load(true);
        return;
      }
      if (input === "/") {
        filterBox.start();
        setCursor(0);
        return;
      }
      if (input === "j" || key.downArrow) {
        setCursor(Math.min(index + 1, Math.max(rows.length - 1, 0)));
        return;
      }
      if (input === "k" || key.upArrow) {
        setCursor(Math.max(index - 1, 0));
        return;
      }
      if (isTop(input, key)) {
        setCursor(0);
        return;
      }
      if (isBottom(input, key)) {
        setCursor(Math.max(rows.length - 1, 0));
        return;
      }
      if (!selected) return;
      setNote(null);
      if (key.return) {
        if (selected.state === "open" && selected.pr) setReviewing(selected.pr.id);
        else setNote({ text: `${selected.name} has no open pull request. Press o to create one.` });
      } else if (input === "o" || input === "n") {
        if (selected.state === "open") {
          setNote({ text: `${selected.name} already has #${selected.pr?.id}. Press Enter.` });
        } else if (selected.isDefault) {
          setNote({ text: `${selected.name} is the default branch.`, error: true });
        } else {
          onCreate(selected.name);
          exit();
        }
      } else if (input === "d") {
        const refused = actions.refusal(selected);
        if (refused) setNote({ text: refused, error: true });
        else setConfirmDelete(selected);
      } else if (input === " ") {
        const switchBranch = actions.switchBranch;
        if (!switchBranch)
          setNote({ text: "Switching needs a clone of the repository.", error: true });
        else void act(() => switchBranch(selected), `Switched to ${selected.name}.`);
      } else if (input === "u") {
        setNote({ text: actions.consoleUrl(selected.name) });
      }
    },
    { isActive: reviewing === null && !help.open },
  );

  if (reviewing !== null) {
    return (
      <ReviewApp
        service={service}
        repository={actions.repository}
        start={{ pullRequestId: reviewing }}
        onExit={() => {
          setReviewing(null);
          // An approval, merge or close may have changed the row.
          void load(false);
        }}
      />
    );
  }

  if (help.open)
    return (
      <HelpMenu
        title="Branches help"
        sections={[{ keys: BRANCH_HELP }]}
        onClose={help.close}
        onRun={help.run}
      />
    );

  const bottom: { text: string; style: TextProps } = confirmDelete
    ? {
        text: `Delete origin/${printable(confirmDelete.name)} on CodeCommit? (Enter/y, Esc/n)`,
        style: { color: "yellow" },
      }
    : busy || (loading && table)
      ? { text: "Working...", style: { color: "cyan" } }
      : note
        ? { text: printable(note.text), style: note.error ? { color: "red" } : {} }
        : {
            text: `Enter review o new PR d delete${actions.switchBranch ? " Space switch" : ""} / filter R refresh u URL${onSwitch ? " r repositories 1 home 3 browse" : ""} q quit ? help`,
            style: { dimColor: true },
          };
  const width = Math.max(terminal.columns - 2, 1);
  // The bottom line wraps rather than lose words: count its rows.
  const height = Math.max(terminal.rows - CHROME_LINES - wrappedRows(bottom.text, width), 3);
  const top = windowStart(index, height, rows.length);
  const visible = rows.slice(top, top + height);
  // From the whole table, so the columns hold still while a filter is typed.
  const all = table?.rows ?? [];
  const layout = branchLayout(
    width,
    Math.max(8, ...all.map((r) => stringWidth(printable(r.name)))),
    all.some((r) => r.pr || r.rules || targetLabel(r)),
  );

  return (
    <Box flexDirection="column" paddingX={1}>
      <Text bold color="cyan" wrap="truncate">
        lazycc — branches of {actions.repository}
      </Text>
      <FilterLine state={filterBox} />
      {loading && !table ? (
        <Text color="cyan">Loading...</Text>
      ) : loadError ? (
        <Text color="red">Error: {printable(loadError)}</Text>
      ) : rows.length === 0 ? (
        <Text dimColor>{filter ? "No branch matches." : "No branches."}</Text>
      ) : (
        visible.map((row) => (
          <BranchLine key={row.name} row={row} selected={row === selected} layout={layout} />
        ))
      )}
      <Box marginTop={1}>
        <Text {...bottom.style}>{bottom.text}</Text>
      </Box>
    </Box>
  );
}

/** Cursor, state, ahead/behind and last commit: the columns beside the name and PR. */
const FIXED = { cursor: 2, state: 8, counts: 10, last: 18 };
/** The name column, with its "* " default mark and two cells of gap. */
const NAME = { min: 14, max: 44 };
/** What a long name leaves to the PR column, when a row has a PR to show. */
const MIN_PR = 16;

interface BranchLayout {
  readonly width: number;
  readonly name: number;
  readonly counts: boolean;
  readonly last: boolean;
  readonly pr: number;
}

/**
 * Column widths for a row `width` cells wide whose widest name is `widest`
 * cells. The name column gives way first, down to NAME.min, keeping MIN_PR
 * for a PR if any; then the last commit and the ahead/behind columns go, still
 * keeping MIN_PR. The PR column takes what is left.
 */
function branchLayout(width: number, widest: number, hasPr: boolean): BranchLayout {
  const base = FIXED.cursor + FIXED.state + NAME.min + (hasPr ? MIN_PR : 0);
  const last = width >= base + FIXED.counts + FIXED.last;
  const counts = width >= base + FIXED.counts;
  const others = FIXED.cursor + FIXED.state + (counts ? FIXED.counts : 0) + (last ? FIXED.last : 0);
  const name = Math.max(
    NAME.min,
    Math.min(widest + 4, NAME.max, width - others - (hasPr ? MIN_PR : 0)),
  );
  return { width, name, counts, last, pr: Math.max(width - others - name, 0) };
}

function BranchLine({
  row,
  selected,
  layout,
}: {
  row: BranchRow;
  selected: boolean;
  layout: BranchLayout;
}) {
  const name = `${row.isDefault ? "* " : "  "}${printable(row.name)}`;
  return (
    <Box width={layout.width} overflow="hidden">
      <Box width={FIXED.cursor} flexShrink={0}>
        <Text color="cyan">{selected ? ">" : " "}</Text>
      </Box>
      <Box width={layout.name} flexShrink={0} paddingRight={2}>
        <Text bold={row.isDefault} wrap="truncate">
          {name}
        </Text>
      </Box>
      <Box width={FIXED.state} flexShrink={0}>
        <Text color={STATE_COLOR[row.state]} dimColor={row.state === "none"}>
          {STATE_LABEL[row.state]}
        </Text>
      </Box>
      {layout.counts ? (
        <Box width={FIXED.counts} flexShrink={0}>
          <Text>{row.ahead === undefined ? "" : `↑${row.ahead} ↓${row.behind}`}</Text>
        </Box>
      ) : null}
      {layout.last ? (
        <Box width={FIXED.last} flexShrink={0}>
          <Text dimColor wrap="truncate">
            {row.lastCommit
              ? `${formatRelativeDate(row.lastCommit.date)} ${printable(row.lastCommit.author)}`
              : ""}
          </Text>
        </Box>
      ) : null}
      {layout.pr > 0 ? (
        <Box width={layout.pr} flexShrink={0}>
          <Text wrap="truncate">
            {row.pr ? `#${row.pr.id} ${printable(row.pr.title)}` : ""}
            {row.rules ? (
              <Text color={row.rules.approved ? "green" : "yellow"}>
                {" "}
                {rulesSummary(row.rules)}
              </Text>
            ) : null}
            {targetLabel(row) ? <Text color="yellow"> {targetLabel(row)}</Text> : null}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}

const STATE_COLOR: Record<BranchRow["state"], string> = {
  open: "green",
  merged: "magenta",
  none: "white",
};

const BRANCH_HELP: HelpSection["keys"] = [
  ["j / k, ↓ / ↑", "Move"],
  ["< / >, Home / End", "First / last branch"],
  ["Enter", "Review the branch's open PR", "\r"],
  ["o / n", "Create a PR from the branch", "o"],
  ["d", "Delete the branch on CodeCommit (not the local one)", "d"],
  ["Space", "Switch to the branch (git switch, clone only)", " "],
  ["/", "Filter by name", "/"],
  ["R", "git fetch origin and reload", "R"],
  ["u", "Show the branch's console URL", "u"],
  ["r / Ctrl+r", "Pick the repository", "r"],
  ["1", "Home", "1"],
  ["3", "Browse", "3"],
  ["q / Ctrl+c", "Quit"],
];
