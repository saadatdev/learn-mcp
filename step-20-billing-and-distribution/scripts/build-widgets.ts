import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";

// Build the MCP Apps widgets: `npm run build:widgets` (also run first by
// typecheck, test, dev and deploy).
//
// Each widget is a small React app in widgets/<name>.tsx. A host (Claude,
// ChatGPT) shows it in a sandboxed iframe whose default Content Security
// Policy blocks every outside request: no CDN, no fonts, no fetch. So each
// widget must be ONE self-contained HTML page, with its JavaScript and CSS
// inside it. This script:
//
//  1. bundles widgets/<name>.tsx with esbuild into one minified ES module
//     (React, ext-apps and the shared Zod contracts included);
//  2. puts that module and the CSS into an HTML page;
//  3. names the page ui://stockroom/<name>.<hash>.html, where <hash> comes from
//     its content, so a changed widget gets a new URI and no host can keep
//     showing a cached old copy;
//  4. writes src/ui/widgets.generated.ts (the pages as strings, for the Worker)
//     and widgets/dist/<name>.html (to look at, or measure). Both are build
//     output and git-ignored.

// The step folder, with a trailing slash. (import.meta.dirname is this script's own folder, scripts/.)
const ROOT = `${resolve(import.meta.dirname, "..")}/`;

const WIDGETS = [
  { name: "orders-table", title: "Orders" },
  { name: "sales-chart", title: "Sales" },
  { name: "order-form", title: "New order" },
  { name: "task-status", title: "Sales report" }, // step 14
  { name: "dashboard", title: "Sales dashboard" }, // step 19
  { name: "plan-usage", title: "Plan and usage" }, // step 20
] as const;

/** Hosts cache the HTML once per URI, but keep it small anyway: fail the build if a page grows past this. */
const MAX_PAGE_BYTES = 1_500_000;

async function bundle(entry: string): Promise<string> {
  const result = await esbuild.build({
    entryPoints: [entry],
    absWorkingDir: ROOT,
    bundle: true,
    write: false,
    minify: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    // React's production build: smaller, and without development warnings.
    define: { "process.env.NODE_ENV": '"production"' },
    // ext-apps imports "zod/v4" and our contracts import "zod": the same Zod 4
    // under two names. Without this alias the bundle carries two copies.
    alias: { "zod/v4": "zod" },
    // Keep the licence notices of React and the other packages, at the end.
    legalComments: "eof",
    logLevel: "warning",
  });
  const js = result.outputFiles?.[0]?.text;
  if (!js) throw new Error(`esbuild produced no output for ${entry}`);
  return js;
}

/** One self-contained page. "</script" inside the code would end the script tag early, so it is escaped. */
function page(title: string, css: string, js: string): string {
  const safeJs = js.replace(/<\/script/gi, "<\\/script");
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    `<style>${css}</style>`,
    "</head>",
    "<body>",
    '<div id="root"></div>',
    `<script type="module">${safeJs}</script>`,
    "</body>",
    "</html>",
  ].join("\n");
}

/**
 * Step 16: widgets show text other people wrote (customer and product names),
 * so they must render it as text. React does, unless code opts out: refuse the
 * ways of putting a string into the page as HTML, or of running it as code.
 */
const RAW_HTML_SINKS = /dangerouslySetInnerHTML|\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|\beval\s*\(|new\s+Function\s*\(/;

/** Fail the build if any widget source file uses a raw-HTML sink. */
async function refuseRawHtml(): Promise<void> {
  const dirs = [`${ROOT}widgets`, `${ROOT}widgets/shared`, `${ROOT}widgets/library`];
  for (const dir of dirs) {
    for (const file of await readdir(dir)) {
      if (!/\.(tsx?|jsx?)$/.test(file)) continue;
      const source = await readFile(`${dir}/${file}`, "utf8");
      const match = source.match(RAW_HTML_SINKS);
      if (match) throw new Error(`${dir}/${file} uses ${match[0]}: widgets must render data as text (SECURITY.md, risk 11).`);
    }
  }
}

async function main(): Promise<void> {
  await refuseRawHtml();
  const css = await readFile(`${ROOT}widgets/shared/styles.css`, "utf8");
  await mkdir(`${ROOT}widgets/dist`, { recursive: true });
  await mkdir(`${ROOT}src/ui`, { recursive: true });

  const built: Array<{ name: string; uri: string; html: string; bytes: number; gzip: number }> = [];
  for (const widget of WIDGETS) {
    const js = await bundle(`widgets/${widget.name}.tsx`);
    const html = page(widget.title, css, js);
    const bytes = Buffer.byteLength(html);
    if (bytes > MAX_PAGE_BYTES) throw new Error(`${widget.name} is ${bytes} bytes, over the ${MAX_PAGE_BYTES}-byte budget.`);
    const hash = createHash("sha256").update(html).digest("hex").slice(0, 10);
    const uri = `ui://stockroom/${widget.name}.${hash}.html`;
    await writeFile(`${ROOT}widgets/dist/${widget.name}.html`, html);
    built.push({ name: widget.name, uri, html, bytes, gzip: gzipSync(html).length });
  }

  const entries = built
    .map((w) => `  ${JSON.stringify(w.name)}: {\n    uri: ${JSON.stringify(w.uri)},\n    bytes: ${w.bytes},\n    html: ${JSON.stringify(w.html)},\n  },`)
    .join("\n");
  await writeFile(
    `${ROOT}src/ui/widgets.generated.ts`,
    "// Generated by scripts/build-widgets.ts from widgets/*.tsx. Don't edit it: run `npm run build:widgets`.\n" +
      "// Git-ignored build output: every widget as one self-contained HTML page, and its ui:// URI.\n\n" +
      `export const WIDGET_PAGES = {\n${entries}\n} as const;\n\n` +
      "export type WidgetName = keyof typeof WIDGET_PAGES;\n",
  );

  for (const w of built) {
    console.log(`${w.name.padEnd(13)} ${(w.bytes / 1024).toFixed(0).padStart(5)} KB (${(w.gzip / 1024).toFixed(0)} KB gzipped)  ${w.uri}`);
  }
}

main().catch((error: unknown) => {
  console.error(`build:widgets failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
