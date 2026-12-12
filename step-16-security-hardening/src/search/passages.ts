// Splitting a policy document into passages: one passage per numbered rule.
// No imports, so the Worker (add_policy_document) and the Node scripts
// (npm run embed, npm run eval:retrieval) split documents in exactly one way.
//
// Why one rule per passage (book lessons 19.13 and 19.16): a rule is the unit
// an answer cites ("Discount policy, line 5"), and it is small enough that its
// embedding means one thing. A whole document as one passage mixes discounts,
// approvals and exceptions into one blurred vector; in the book's measurement
// it found 7 of 10 answers against 10 of 10 for one passage per rule.

export type Passage = {
  /** The line the rule starts on, counting the document's first line as 1. */
  line: number;
  /** The rule's text, with its number, e.g. "2. Discounts from 10% ... approval." */
  content: string;
};

export type SplitDocument = {
  /** The first "# " heading, if there is one. */
  title: string | null;
  passages: Passage[];
};

/** "1. text" or "1) text", optionally indented. */
const RULE = /^\s*(\d{1,3})[.)]\s+(\S.*)$/;
const HEADING = /^#{1,6}\s+(\S.*)$/;

/**
 * Split a document into its numbered rules. A rule may run on over the next
 * lines (until a blank line, a heading or the next number); those lines are
 * joined onto it. Text that isn't part of a rule (the title, an introduction)
 * is not a passage: the policies are the rules.
 */
export function splitRules(text: string): SplitDocument {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let title: string | null = null;
  const passages: Passage[] = [];
  let current: Passage | null = null;

  lines.forEach((raw, index) => {
    const line = raw.trim();
    const heading = HEADING.exec(line);
    const rule = RULE.exec(raw);
    if (heading) {
      title ??= heading[1]!.trim();
      current = null;
    } else if (rule) {
      current = { line: index + 1, content: `${rule[1]}. ${rule[2]!.trim()}` };
      passages.push(current);
    } else if (line === "") {
      current = null;
    } else if (current) {
      current.content += ` ${line}`;
    }
  });
  return { title, passages };
}
