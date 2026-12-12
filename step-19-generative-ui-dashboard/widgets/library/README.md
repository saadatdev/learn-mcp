# The widget library (step 19)

Small React parts that every Stockroom screen is built from. The model never
picks these directly: it picks a **tool** (or, for `show_dashboard`, a list of
**panel types** from `src/contracts/dashboard.ts`), and the widget maps each
panel type to one of these parts. So the model composes the screen from
approved parts only, and the server fills in the data (book lesson 20.10).

| Part | File | Props (all take `locale`) | Used by |
| --- | --- | --- | --- |
| `Panel` | `panel.tsx` | `title`, `status`, `message`, `children` | dashboard (every panel) |
| `KpiCards` | `kpi-cards.tsx` | `metrics` (label, value, previous, change, format), `comparisonLabel` | dashboard `kpis` |
| `BarChart` | `bar-chart.tsx` | `bars` (from `scaleBars` / `bars`), `timeline`, `format`, `label` | sales-chart, dashboard `chart` |
| `DataTable` | `data-table.tsx` | `columns` (key, label, format), `rows`, `caption` | dashboard `table` |
| `OrderForm` | `order-form.tsx` | `app`, `data` (an `OrderFormOutput`), `onSaved` | order-form, dashboard `order_form` |
| `ReportSummary` | `report-summary.tsx` | `from`, `to`, `totals`, `topProducts` | task-status, dashboard `report` |

Rules every part keeps:

- **Text only.** Data is rendered as React text, never as HTML (`build-widgets.ts`
  refuses `dangerouslySetInnerHTML` and the other raw-HTML sinks in this folder too).
- **Host theming.** Colours, fonts and radii come from the `--sr-*` variables in
  `widgets/shared/styles.css`, which follow the host's MCP Apps CSS variables and
  light or dark theme. No part sets its own colours.
- **Accessible.** Charts carry a sentence as their `aria-label`; status messages are
  `role="status"` or `role="alert"`.
- **No data fetching of their own** except `OrderForm`, which saves through
  `create_order` with the user's own token, exactly like the model would.
