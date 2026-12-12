import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { type Passage, splitRules } from "../../src/search/passages.ts";

// The sample policy sets in policies/<set>/: one Markdown file per document.
// The file name (without .md) is the document ID answers cite, its "# "
// heading is the title, and each numbered rule is one passage.

export const POLICY_SETS = ["company-a", "company-b"] as const;
export type PolicySet = (typeof POLICY_SETS)[number];

export type PolicyDocument = { documentId: string; title: string; passages: Passage[] };

export function isPolicySet(value: string | undefined): value is PolicySet {
  return (POLICY_SETS as readonly string[]).includes(value ?? "");
}

/** Read and split every document of one set, in file-name order. */
export async function loadPolicySet(set: PolicySet): Promise<PolicyDocument[]> {
  // Relative to the step folder, which npm scripts run from (like db/migrations).
  const folder = join("policies", set);
  const files = (await readdir(folder)).filter((name) => name.endsWith(".md")).sort();
  return Promise.all(
    files.map(async (file) => {
      const documentId = file.slice(0, -".md".length);
      const { title, passages } = splitRules(await readFile(join(folder, file), "utf8"));
      if (!title) throw new Error(`policies/${set}/${file} has no "# " heading to use as its title.`);
      if (passages.length === 0) throw new Error(`policies/${set}/${file} has no numbered rules.`);
      return { documentId, title, passages };
    }),
  );
}
