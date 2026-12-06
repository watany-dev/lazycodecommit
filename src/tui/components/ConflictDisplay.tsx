import { Box, Text } from "ink";
import React from "react";
import type { ConflictSummary, MergeStrategy } from "../../core/review.js";
import { printable } from "../../core/text.js";
import { useKeys } from "../hooks/useKeys.js";

export function ConflictDisplay({
  conflictSummary,
  strategy,
  rows = Infinity,
  onDismiss,
}: {
  conflictSummary: ConflictSummary;
  strategy: MergeStrategy;
  /** The rows the box may take; files past them are counted, not listed. */
  rows?: number;
  onDismiss: () => void;
}) {
  useKeys(() => {
    onDismiss();
  });

  const { conflictCount, conflictFiles } = conflictSummary;
  // Five rows are the title, the blank lines, the advice and the key line.
  const room = Math.max(rows - 5, 1);
  const shown = conflictFiles.length > room ? conflictFiles.slice(0, room - 1) : conflictFiles;
  return (
    <Box flexDirection="column">
      {conflictCount > 0 ? (
        <>
          <Text color="red">
            ✗ Cannot merge: {conflictCount} conflicting file{conflictCount !== 1 ? "s" : ""}
          </Text>
          <Text> </Text>
          {shown.map((file) => (
            // Cut at the start: the file name is the part to keep.
            <Box key={file} paddingLeft={1}>
              <Text wrap="truncate-start">{printable(file)}</Text>
            </Box>
          ))}
          {shown.length < conflictFiles.length && (
            <Text dimColor> and {conflictFiles.length - shown.length} more</Text>
          )}
          <Text> </Text>
          <Text>Resolve conflicts before merging.</Text>
        </>
      ) : strategy === "fast-forward" ? (
        // CodeCommit answers mergeable: false with no conflicts when the
        // destination has commits the source does not.
        <>
          <Text color="red">✗ Cannot fast-forward: the destination branch has moved on.</Text>
          <Text>Choose squash or three-way merge instead.</Text>
        </>
      ) : (
        <Text color="red">✗ CodeCommit says the branches cannot be merged with {strategy}.</Text>
      )}
      <Text dimColor>Press any key to return</Text>
    </Box>
  );
}
