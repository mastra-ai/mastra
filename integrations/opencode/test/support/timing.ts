// Read when this module is first evaluated. The contract harness clears the environment when it
// loads, so a contract test imports this module before the harness.

/** Whether the tests print their timing figures: set `MASTRA_OM_TIMING=1` to see them. */
export const SHOW_TIMING = process.env.MASTRA_OM_TIMING === '1';

/** Prints a timing line when {@link SHOW_TIMING} is set. */
export function reportTiming(line: string): void {
  if (SHOW_TIMING) console.log(line);
}
