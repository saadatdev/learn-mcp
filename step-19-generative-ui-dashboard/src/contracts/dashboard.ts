import { z } from "zod";
import { formCustomerSchema, formProductSchema } from "./order-form";
import { STAGES } from "./sales-report";

// Step 19: the intent-driven dashboard's contract, shared by show_dashboard
// (src/tools/show-dashboard.ts) and the Dashboard widget (widgets/dashboard.tsx).
// Pure Zod, see orders.ts: the widget build bundles this file into browser code.
//
// Generative UI with APPROVED PARTS (book lesson 20.10). The model never sends
// data or markup. It sends a LAYOUT: which panels from the library below to
// show, in which order, for which period. The server checks the layout
// against this schema (any other panel type or key is refused), fetches every
// number itself from the caller's own company, decides what this caller may
// see, and returns the filled panels. The widget draws only these types.
//
// The descriptions below are written for the model: they are how it picks
// one panel over another, so each says what the panel answers and when not
// to use it.

// ---------------------------------------------------------------- the period

/** Periods the model (or the widget's period buttons) can ask for, relative to today in UTC. */
export const PERIOD_PRESETS = [
  "this_month",
  "last_month",
  "this_quarter",
  "last_quarter",
  "this_year",
  "last_year",
  "last_30_days",
  "last_90_days",
  "all_time",
] as const;
export type PeriodPreset = (typeof PERIOD_PRESETS)[number];

/** The periods the widget offers as buttons (the rest stay available to the model). */
export const WIDGET_PERIODS: readonly PeriodPreset[] = ["this_month", "last_month", "this_quarter", "last_quarter", "this_year", "last_year"];

export const COMPARISONS = ["previous_period", "same_period_last_year", "none"] as const;
export type Comparison = (typeof COMPARISONS)[number];

// ---------------------------------------------------------------- the library

export const KPI_METRICS = ["revenue", "orders", "units", "average_order_value", "active_customers"] as const;
export type KpiMetric = (typeof KPI_METRICS)[number];

export const CHART_GROUPS = ["month", "product", "customer"] as const;
export const CHART_METRICS = ["revenue", "orders", "units"] as const;
export const TABLE_SOURCES = ["orders", "top_products", "top_customers"] as const;

/** Every panel type the library has, in the order the model should usually place them. */
export const PANEL_TYPES = ["kpis", "chart", "table", "report", "draft", "imports", "order_form"] as const;
export type PanelType = (typeof PANEL_TYPES)[number];

/** Panels that make sense once per dashboard; chart and table may repeat with different settings. */
export const SINGLE_PANELS: readonly PanelType[] = ["kpis", "report", "draft", "imports", "order_form"];

/** At most this many panels on one dashboard: a screen, not a report; and a small result. */
export const MAX_PANELS = 6;
export const MAX_CHART_ROWS = 24;
export const MAX_TABLE_ROWS = 20;

/** A title the model may give a panel or the dashboard. Shown as plain text, never as HTML. */
const titleText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^<>\u0000-\u001f]*$/, "Plain text only: no angle brackets or control characters.");

const panelTitle = titleText(60).optional().describe("A short heading for this panel, in the user's words. Leave out for the default.");

export const kpisPanelSchema = z
  .strictObject({
    type: z.literal("kpis"),
    title: panelTitle,
    metrics: z
      .array(z.enum(KPI_METRICS))
      .min(1)
      .max(4)
      .default(["revenue", "orders", "average_order_value"])
      .describe(
        "Which headline numbers to show as KPI cards, each with its change against the comparison period: " +
          "revenue (PKR), orders, units, average_order_value (revenue per order) or active_customers (customers who ordered).",
      ),
  })
  .describe("KPI cards: a few headline numbers for the period and how they changed. Use for \"how did we do\", \"are we up or down\".");

export const chartPanelSchema = z
  .strictObject({
    type: z.literal("chart"),
    title: panelTitle,
    groupBy: z
      .enum(CHART_GROUPS)
      .describe("month: a trend over time (columns, oldest first). product or customer: a ranking (bars, largest first)."),
    metric: z.enum(CHART_METRICS).default("revenue").describe("What the bars measure. The user can switch it in the chart."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_CHART_ROWS)
      .default(12)
      .describe(
        `How many months, products or customers (at most ${MAX_CHART_ROWS}). Rankings take the top ones by revenue, ` +
          "shown largest first by the chosen metric.",
      ),
  })
  .describe("A bar chart of sales totals. Use for trends (\"how are sales trending\") and rankings (\"best products\").");

export const tablePanelSchema = z
  .strictObject({
    type: z.literal("table"),
    title: panelTitle,
    source: z
      .enum(TABLE_SOURCES)
      .describe(
        "orders: the period's individual orders, newest first. top_products or top_customers: a ranking with orders, " +
          "units, revenue and each one's share of the period's revenue.",
      ),
    limit: z.number().int().min(1).max(MAX_TABLE_ROWS).default(10).describe(`Rows to show (at most ${MAX_TABLE_ROWS}).`),
    customer: z.string().trim().min(1).max(100).optional().describe("orders only: customers whose name contains this text."),
    product: z.string().trim().min(1).max(100).optional().describe("orders only: orders with a product whose name contains this text."),
  })
  .describe("A table. Use when the user wants to see the rows behind a number: which orders, which customers, which products.");

export const reportPanelSchema = z
  .strictObject({ type: z.literal("report"), title: panelTitle })
  .describe(
    "The newest sales report the user can see (their own; an admin sees every report in the company): its stage and, once built, " +
      "its totals and top products. Use for \"where's my report\". To START a report use generate_sales_report instead.",
  );

export const draftPanelSchema = z
  .strictObject({ type: z.literal("draft"), title: panelTitle })
  .describe("The user's own draft order (customer, lines, estimated total). Use for \"what's in my draft\".");

export const importsPanelSchema = z
  .strictObject({ type: z.literal("imports"), title: panelTitle })
  .describe("Admins only: the progress of the user's newest bulk import (rows imported, failed, still to do). Use for \"pending imports\".");

export const orderFormPanelSchema = z
  .strictObject({ type: z.literal("order_form"), title: panelTitle })
  .describe(
    "An order-entry form inside the dashboard, saved through create_order when the user clicks Create order. Only for a user " +
      "allowed to create orders; for an order on its own, use open_order_form instead.",
  );

/** One panel the model asks for: one of the approved types, nothing else. */
export const panelSpecSchema = z.discriminatedUnion("type", [
  kpisPanelSchema,
  chartPanelSchema,
  tablePanelSchema,
  reportPanelSchema,
  draftPanelSchema,
  importsPanelSchema,
  orderFormPanelSchema,
]);
export type PanelSpec = z.infer<typeof panelSpecSchema>;

const dateText = z.iso.date();

/** show_dashboard's input: the layout the model composes. */
export const dashboardInputSchema = z.strictObject({
  title: titleText(80).optional().describe("The dashboard's heading, in the user's words, e.g. \"Q3 at a glance\". Leave out for a default."),
  period: z
    .enum(PERIOD_PRESETS)
    .optional()
    .describe(
      "The period every sales panel covers, relative to today (UTC): this_month, last_month, this_quarter, last_quarter, " +
        "this_year, last_year, last_30_days, last_90_days or all_time. Default this_year. Or give from and to instead.",
    ),
  from: dateText.optional().describe("A custom period's first day (YYYY-MM-DD), with to. Overrides period."),
  to: dateText.optional().describe("A custom period's last day (YYYY-MM-DD), with from. Overrides period."),
  compareTo: z
    .enum(COMPARISONS)
    .default("previous_period")
    .describe("What the KPI cards compare with: the period just before (default), the same period a year earlier, or nothing."),
  panels: z
    .array(panelSpecSchema)
    .min(1)
    .max(MAX_PANELS)
    .describe(
      `1 to ${MAX_PANELS} panels, top to bottom. Pick the fewest that answer the question; ` +
        "each type at most once, except chart and table, which may appear twice with different settings.",
    )
    .refine((panels) => SINGLE_PANELS.every((type) => panels.filter((panel) => panel.type === type).length <= 1), {
      message: `Each of ${SINGLE_PANELS.join(", ")} may appear at most once.`,
    }),
});
export type DashboardInput = z.infer<typeof dashboardInputSchema>;

// ---------------------------------------------------------------- what comes back

/** How a panel came out. Only "ok" carries data. */
export const PANEL_STATUSES = ["ok", "empty", "not_allowed", "unavailable"] as const;

export const resolvedPeriodSchema = z.object({
  preset: z.enum(PERIOD_PRESETS).nullable().describe("The preset used, or null for a custom from/to."),
  from: z.string().nullable().describe("YYYY-MM-DD, or null for no start (all_time)."),
  to: z.string().nullable().describe("YYYY-MM-DD, or null for no end (all_time)."),
  label: z.string().describe("For people: \"Q3 2026\", \"November 2026\", \"All time\"."),
});
export type ResolvedPeriod = z.infer<typeof resolvedPeriodSchema>;

export const kpiValueSchema = z.object({
  metric: z.enum(KPI_METRICS),
  label: z.string(),
  format: z.enum(["money", "count"]),
  value: z.number(),
  previous: z.number().nullable().describe("The same number for the comparison period, or null without one."),
  change: z.number().nullable().describe("(value - previous) / previous, e.g. 0.12 for +12%. Null without a comparison or when previous is 0."),
});

export const chartRowSchema = z.object({ key: z.string(), label: z.string(), value: z.number() });

/** A table column: the server decides the columns for each source, never the model. */
export const tableColumnSchema = z.object({
  key: z.string(),
  label: z.string(),
  format: z.enum(["text", "date", "money", "count", "percent"]),
});
export const tableCellSchema = z.union([z.string(), z.number(), z.null()]);

export const draftLineViewSchema = z.object({
  product: z.string(),
  quantity: z.number().int(),
  unitPrice: z.number().nullable(),
  lineTotal: z.number().nullable(),
});

const common = {
  index: z.number().int().describe("The panel's position in the requested layout, from 0."),
  title: z.string().describe("The heading shown above the panel."),
  status: z.enum(PANEL_STATUSES),
  message: z.string().nullable().describe("Why a panel is empty, not allowed or unavailable, in words for the user."),
};

export const panelResultSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("kpis"),
    ...common,
    data: z.object({ metrics: z.array(kpiValueSchema) }).nullable(),
  }),
  z.object({
    type: z.literal("chart"),
    ...common,
    data: z
      .object({
        groupBy: z.enum(CHART_GROUPS),
        metric: z.enum(CHART_METRICS),
        rows: z.array(chartRowSchema).describe("Months newest first; products and customers largest value first."),
        groups: z.number().int().describe("How many months, products or customers had sales in the period."),
        more: z.boolean(),
      })
      .nullable(),
  }),
  z.object({
    type: z.literal("table"),
    ...common,
    data: z
      .object({
        source: z.enum(TABLE_SOURCES),
        columns: z.array(tableColumnSchema),
        rows: z.array(z.record(z.string(), tableCellSchema)),
        totalRows: z.number().int().describe("All matching rows, beyond the ones shown."),
        more: z.boolean(),
      })
      .nullable(),
  }),
  z.object({
    type: z.literal("report"),
    ...common,
    data: z
      .object({
        reportId: z.string(),
        from: z.string().describe("YYYY-MM"),
        to: z.string().describe("YYYY-MM"),
        stage: z.enum(STAGES),
        finished: z.boolean(),
        ordersRead: z.number().int(),
        startedByYou: z.boolean(),
        totals: z.object({ orders: z.number().int(), units: z.number().int(), revenue: z.number() }).nullable(),
        topProducts: z.array(z.object({ name: z.string(), revenue: z.number() })),
        startedAt: z.string(),
      })
      .nullable(),
  }),
  z.object({
    type: z.literal("draft"),
    ...common,
    data: z
      .object({
        customerEmail: z.string().nullable(),
        orderDate: z.string().nullable(),
        lines: z.array(draftLineViewSchema),
        estimatedTotal: z.number(),
        expiresAt: z.string().nullable(),
      })
      .nullable(),
  }),
  z.object({
    type: z.literal("imports"),
    ...common,
    data: z
      .object({
        importId: z.string(),
        label: z.string().nullable(),
        status: z.enum(["queued", "running", "finished", "refused", "failed"]),
        finished: z.boolean(),
        totalRows: z.number().int(),
        imported: z.number().int(),
        failed: z.number().int(),
        notProcessed: z.number().int(),
        reason: z.string().nullable(),
        startedAt: z.string(),
      })
      .nullable(),
  }),
  z.object({
    type: z.literal("order_form"),
    ...common,
    data: z
      .object({
        customers: z.array(formCustomerSchema),
        products: z.array(formProductSchema),
        moreCustomers: z.boolean(),
        moreProducts: z.boolean(),
        dates: z.object({ earliest: z.string(), latest: z.string(), today: z.string() }),
      })
      .nullable(),
  }),
]);
export type PanelResult = z.infer<typeof panelResultSchema>;

export const dashboardOutputSchema = z.object({
  title: z.string(),
  period: resolvedPeriodSchema,
  comparison: resolvedPeriodSchema.nullable().describe("The period the KPI cards compare with, or null."),
  compareTo: z.enum(COMPARISONS),
  companyHasSalesData: z.boolean().describe("False when the company has no orders at all yet."),
  layout: z.array(panelSpecSchema).describe("The layout as requested (defaults filled in), so the widget can redraw it for another period."),
  panels: z.array(panelResultSchema).describe("One result per requested panel, in the same order."),
});
export type DashboardOutput = z.infer<typeof dashboardOutputSchema>;
