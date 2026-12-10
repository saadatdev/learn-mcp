# Sample sales policies

Two companies' sales policies, written as numbered rules so that each rule
becomes one passage (`src/search/passages.ts`). `npm run embed` loads one set
into one company:

- `company-a/`: the shared-tier sample company. Discounts up to **15%** with approval.
- `company-b/`: the enterprise-tier sample company. Stricter: discounts up to **8%**, no exceptions.

Each file's name (without `.md`) is the document ID that answers cite, and its
`# ` heading is the title. The line numbers that answers cite are the file's
own line numbers: line 1 is the heading, line 2 is blank, so rule 1 is on line 3.
`evals/retrieval.json` refers to these lines, so if you edit a file, re-check
the question set (`npm run eval:retrieval`).
