import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_PAGES, type WidgetName } from "./widgets.generated";

// The MCP Apps widgets as ui:// resources (step 9).
//
// How a tool gets a screen (book lesson 20.3):
//  1. The widget's HTML page is registered as a resource with the MCP Apps
//     MIME type, text/html;profile=mcp-app (registerWidgets, below).
//  2. A tool points to it in _meta.ui.resourceUri (widgetMeta, used by
//     registerAppTool in list_orders, get_sales_summary, open_order_form,
//     from step 14 generate_sales_report, from step 19 show_dashboard, and from
//     step 20 get_my_plan).
//  3. When the model calls the tool, the host reads the resource, shows the
//     page in a sandboxed iframe, and hands it the tool's result.
// Hosts without MCP Apps ignore _meta and show the tool's text answer instead.
//
// The pages come from scripts/build-widgets.ts (widgets/*.tsx), each one a
// self-contained HTML file. They hold no data: every company gets exactly the
// same page, and the data arrives only in the caller's own tool result. So
// these resources are safe to list to anyone who is signed in.

const RESOURCES: Record<WidgetName, { title: string; description: string }> = {
  "orders-table": {
    title: "Orders table",
    description:
      "Interactive table of the signed-in company's orders, shown with list_orders results: open an order's lines, load more orders.",
  },
  "sales-chart": {
    title: "Sales chart",
    description:
      "Bar chart of the signed-in company's sales by month, product or customer, shown with get_sales_summary results: " +
      "switch the measure, regroup, or read the numbers as a table.",
  },
  "order-form": {
    title: "Order form",
    description:
      "Order-entry form for the signed-in company, shown by open_order_form: pick a customer, products and quantities, " +
      "then Create order saves it through create_order.",
  },
  "task-status": {
    title: "Sales report progress",
    description:
      "Progress of one of the signed-in user's sales reports, shown by generate_sales_report: the stage, orders read so far, " +
      "and the totals once it is ready. It checks get_report_status every few seconds until the report is finished.",
  },
  "plan-usage": {
    title: "Plan and usage",
    description:
      "The signed-in company's plan and this month's usage against its limits, shown by get_my_plan. For an owner or admin, " +
      "upgrade and billing buttons open Stripe in the browser, outside the chat; the widget never takes payment itself.",
  },
  dashboard: {
    title: "Sales dashboard",
    description:
      "Intent-driven sales dashboard, shown by show_dashboard: the panels the model chose for the user's question (KPI cards, " +
      "charts, tables, the newest sales report, the draft order, imports, an order form), filled with the signed-in company's " +
      "data. The user can switch the period; the same layout is fetched again through show_dashboard.",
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
