# The widget library (from step 19, reused by Mission Hours)

Small React parts that every Mission Hours screen is built from. The model never
picks these directly: it picks a **tool** (`todays_brief`, `grant_deadlines`,
`program_numbers`, `budget_check`), the tool names its screen, and the screen
lays out these approved parts and fills them with the tool's result. So every
screen is made of the same tested pieces, and the server supplies the data
(book lesson 20.10).

| Part | File | Props (all take `locale`) | Used by |
| --- | --- | --- | --- |
| `Panel` | `panel.tsx` | `title`, `status`, `message`, `children` | brief (each section) |
| `KpiCards` | `kpi-cards.tsx` | `metrics` (label, value, previous, change, format), `comparisonLabel` | brief (the headline numbers) |
| `BarChart` | `bar-chart.tsx` | `bars` (from `scaleBars` in `widgets/shared/chart.ts`), `timeline`, `format`, `label` | program-chart |
| `DataTable` | `data-table.tsx` | `columns` (key, label, format), `rows`, `caption` | brief, deadlines, program-chart, budget |

Rules every part keeps:

- **Text only.** Data is rendered as React text, never as HTML (`build-widgets.ts`
  refuses `dangerouslySetInnerHTML` and the other raw-HTML sinks in this folder too).
- **Student counts as given.** A count the server suppressed arrives as "<5" or
  "hidden" and is shown exactly so (`shown()` in `widgets/shared/format.ts`); no
  part works out, charts or totals a suppressed number. The program chart draws no
  bar for a count that isn't exact.
- **Host theming.** Colours, fonts and radii come from the `--sr-*` variables in
  `widgets/shared/styles.css`, which follow the host's MCP Apps CSS variables and
  light or dark theme. No part sets its own colours.
- **Accessible.** Charts carry a sentence as their `aria-label`; status messages are
  `role="status"` or `role="alert"`.
- **No data fetching of their own.** The deadlines and program-chart screens can
  call their own tool again (a wider window, another year) through the MCP Apps
  bridge, with the user's own token, exactly as the model would. Nothing writes.
