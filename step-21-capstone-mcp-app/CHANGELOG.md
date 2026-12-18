# Changelog: Mission Hours

Newest first. Each entry says what changed for staff, any migration, and anything clients must do.

## 0.21.0 (2026-12-13): first version

- **New product.** Mission Hours, the program and grants assistant for small youth nonprofits, built on the step 20 platform with the sales domain, Stripe billing, imports, events, the report Workflow, Durable Objects and the enterprise tier removed.
- **Tools:** `todays_brief`, `program_numbers`, `class_status`, `term_numbers`, `demographics`, `grant_deadlines`, `grant_money`, `funder_history`, `budget_check`, `explore_data`, `note_unanswered`, plus `who_am_i` and `read_skill`.
- **Screens:** today's brief, grant deadlines, program numbers chart, budget panel.
- **Extras:** the `board-prep` and `grant-report-numbers` skills; funder guidelines and definitions as resources; the `weekly_brief`, `board_prep`, `grant_report_numbers` and `term_review` prompts.
- **Scopes:** `missionhours:read` and `missionhours:write` (replacing the `stockroom:*` scopes). Clients connect fresh.
- **Migrations:** Neon `db/migrations/0001` to `0004` (schema `missionhours`, its own history); D1 `0001_better_auth` and `0002_tenants`.
