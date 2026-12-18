# Bugs found in step 20

## 1. PlanUsage widget usage labels run into the count (`"tool calls0 of 1,000"`)

- **Symptom:** In the `PlanUsage` widget (`get_my_plan`), each usage row rendered its label directly against the count with no space or flex gap (e.g. `tool calls0 of 1,000` and `report-months0 of 24`).
- **Cause:** `UsageBar` in `widgets/plan-usage.tsx` wrapped the two `<span>` elements in `<div className="lines">`, but `widgets/shared/styles.css` only gave `display: flex; justify-content: space-between; gap: 16px` to `.lines li` (for `<ul>` lists), not to `.lines` itself, and there was no whitespace between the two `<span>`s.
- **Fix:** Added `.line` to the flex row rule in `widgets/shared/styles.css` (`.lines li, .line`), switched `UsageBar`'s header row to `<div className="line">`, and added an explicit space (`{" "}`) between the label and count spans so both visual layout and plain-text rendering keep them apart.
- **Test:** `test/widget-pages.test.ts` ("plan-usage lays out each usage label and count apart, with a space between them, and holds no checkout form").
- **Fixed:** `widgets/plan-usage.tsx`, `widgets/shared/styles.css`
