Live MCP URL: https://learn-mcp-step-07.saadat-mcp.workers.dev/mcp (placeholder until the first deploy)

# Step 07 notes: multi-tenant MCP server

The design and the test results are in [TENANCY.md](TENANCY.md). What was
built prompt by prompt, and what is left to do by hand, is in
[HANDOFF.md](HANDOFF.md).

## Databases and resources

| What | Name | Notes |
|---|---|---|
| Worker | `learn-mcp-step-07` | deploys beside steps 1–6 |
| D1 (sign-in, tenant registry) | `learn-mcp-step-07-auth` | Better Auth tables + `tenant` |
| Shared business database | Neon `step-07` (`ep-flat-sky-bibf4ig3`) | dev: `step-07-dev`; tests: `step-05-test` (shared with steps 5 and 6, never run them together) |
| Dedicated (enterprise) database | Neon project `stockroom-enterprise`, branch `enterprise` (`ep-lively-salad-biwrl77q`) | dev: `enterprise-dev`; tests: `enterprise-test` |
| Hyperdrive, shared | `learn-mcp-step-07` → `HYPERDRIVE` | verify-full, caching off |
| Hyperdrive, enterprise | `learn-mcp-step-07-enterprise` → `HYPERDRIVE_ENTERPRISE` | verify-full, caching off |
| KV (settings cache) | `learn-mcp-step-07-cache` → `CACHE` | keys `org:<orgId>:settings` only |

## Tools (14)

who_am_i, list_company_members, describe_schema, answer_business_question,
compare_designs, list_orders, get_order, get_sales_summary, create_order,
list_my_companies, get_company_settings, update_company_settings (admin),
invite_member (admin), remove_member (admin). None takes a company or user ID.

## Cross-tenant suite

`test/tenancy/`: 150 attempts by a shared-tier company to reach a dedicated-tier
company, and every one fails. Three planted bugs were each caught. The details
are in TENANCY.md section 6. The whole suite is 591 tests.

## Practice

Practice: _(my answers to the 15 questions, before opening the answers)_

## Reflection

