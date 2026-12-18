import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_PAGES, type WidgetName } from "./widgets.generated";

// The MCP Apps widgets as ui:// resources (step 9).
//
// How a tool gets a screen (book lesson 20.3):
//  1. The widget's HTML page is registered as a resource with the MCP Apps
//     MIME type, text/html;profile=mcp-app (registerWidgets, below).
//  2. A tool points to it in _meta.ui.resourceUri (widgetMeta, used by
//     registerAppTool in todays_brief, grant_deadlines, program_numbers and
//     budget_check).
//  3. When the model calls the tool, the host reads the resource, shows the
//     page in a sandboxed iframe, and hands it the tool's result.
// Hosts without MCP Apps ignore _meta and show the tool's text answer instead.
//
// The pages come from scripts/build-widgets.ts (widgets/*.tsx), each one a
// self-contained HTML file. They hold no data: every nonprofit gets exactly the
// same page, and the data arrives only in the caller's own tool result. So
// these resources are safe to list to anyone who is signed in.

const RESOURCES: Record<WidgetName, { title: string; description: string }> = {
  brief: {
    title: "Today's brief",
    description:
      "The signed-in nonprofit's brief, shown by todays_brief: headline counts, grant deadlines overdue and due soon, classes " +
      "to look at, records to clean up, and for directors the budget's state and staff's open questions.",
  },
  deadlines: {
    title: "Grant deadlines",
    description:
      "Table of the nonprofit's grant deadlines, shown by grant_deadlines: overdue first, with buttons to widen the window " +
      "or show submitted ones (grant_deadlines again, with the user's own token).",
  },
  "program-chart": {
    title: "Program numbers",
    description:
      "Bar chart of the nonprofit's programs for one fiscal year, shown by program_numbers: children served, participants, " +
      "sessions or classes, with a table of every number and the previous year a click away.",
  },
  budget: {
    title: "Budget check",
    description:
      "The fiscal year's budget lines beside actuals to date with their pace, shown by budget_check (directors only). " +
      "Says \"Can't tell yet\" when no actuals are entered.",
  },
};

/** The page's settings for the host: a border around it, and no outside origins at all (the default CSP blocks everything). */
const RESOURCE_UI = { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } };

/** The `_meta` a tool needs to open a widget with its result. */
export function widgetMeta(name: WidgetName): { ui: { resourceUri: string } } {
  return { ui: { resourceUri: WIDGET_PAGES[name].uri } };
}

/** Register every widget page as a ui:// resource. */
export function registerWidgets(server: McpServer): void {
  for (const name of Object.keys(WIDGET_PAGES) as WidgetName[]) {
    const { uri, html } = WIDGET_PAGES[name];
    const { title, description } = RESOURCES[name];
    registerAppResource(server, title, uri, { description, _meta: { ui: RESOURCE_UI } }, async () => ({
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: html, _meta: { ui: RESOURCE_UI } }],
    }));
  }
}
