import { useStdout } from "ink";
import { useEffect, useState } from "react";

type Size = { columns: number; rows: number };

const read = (stdout: NodeJS.WriteStream): Size => ({
  columns: stdout.columns || 80,
  rows: stdout.rows || 24,
});

/**
 * The terminal's size, re-read on every resize. Ink lays out the old tree again
 * on a resize but does not re-render it, so a screen that reads stdout.rows
 * directly keeps the old height until a key changes its state (#140).
 */
export function useTerminalSize(): Size {
  const { stdout } = useStdout();
  const [size, setSize] = useState(() => read(stdout));
  useEffect(() => {
    const onResize = () => setSize(read(stdout));
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);
  return size;
}
