// Small-group suppression for student numbers (the client's rule, CLIENT.md).
//
// Mission Hours stores no child, only counts. Even a count can point at a
// child when it is small ("the one 7th-grader at the library site"), so every
// student number a tool returns goes through this module:
//
//   0            shown as 0 (nobody: nothing to protect)
//   1 to N-1     shown as "<N" (N is the company's min_group_size, never below 5)
//   N or more    shown as the number
//
// And when a group of numbers is shown with its total (a demographic
// breakdown, the classes of a term), hiding ONE cell isn't enough: the total
// minus the others gives it back. So if exactly one cell in a group is
// suppressed, the next smallest shown cell is hidden too ("hidden"), and the
// model is told never to subtract to work it out. That is the standard
// "complementary suppression" statistics offices use.

export const HIDDEN = "hidden";
export const MIN_GROUP_FLOOR = 5;

function floorOf(minGroupSize: number): number {
  return Math.max(MIN_GROUP_FLOOR, Math.trunc(minGroupSize));
}

/** A student count as shown: a number, "<5", or "hidden". */
export type ShownCount = number | string;

/** The suppressed form of one count. */
export function suppress(n: number, minGroupSize = MIN_GROUP_FLOOR): ShownCount {
  if (!Number.isInteger(n) || n < 0) throw new RangeError("A student count must be a whole number, 0 or more.");
  const min = floorOf(minGroupSize);
  return n > 0 && n < min ? `<${min}` : n;
}

/** True if a shown count is the real number (not "<5" or "hidden"). */
export function isExact(shown: ShownCount): shown is number {
  return typeof shown === "number";
}

/**
 * Suppress a group of counts that is shown together with its total. Returns
 * the shown values in the same order. At least two cells are withheld
 * whenever any is, so no single small count can be worked out by subtraction.
 */
export function suppressGroup(counts: readonly number[], minGroupSize = 5): ShownCount[] {
  const shown = counts.map((n) => suppress(n, minGroupSize));
  const withheld = shown.filter((value) => !isExact(value)).length;
  if (withheld === 1) {
    // Hide the smallest count still shown (ties: the first), unless it is 0.
    let pick = -1;
    shown.forEach((value, i) => {
      if (isExact(value) && value > 0 && (pick === -1 || value < (shown[pick] as number))) pick = i;
    });
    if (pick !== -1) shown[pick] = HIDDEN;
  }
  return shown;
}

/** A total of student counts, itself suppressed when small. */
export function suppressedTotal(counts: readonly number[], minGroupSize = 5): ShownCount {
  return suppress(counts.reduce((sum, n) => sum + n, 0), minGroupSize);
}

/** The sentence every result with student numbers carries. */
export function suppressionNote(minGroupSize = MIN_GROUP_FLOOR): string {
  const min = floorOf(minGroupSize);
  return `Student numbers from 1 to ${min - 1} are shown as "<${min}", and "hidden" marks a number withheld so a small group can't be worked out; never estimate them or subtract other numbers to find them.`;
}
