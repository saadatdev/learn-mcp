# Distribution: getting Stockroom into Claude's and ChatGPT's directories (step 20)

How the Stockroom sales server would be listed, what each directory checks, and what is still missing. Nothing here has been submitted: this is the preparation. The directory rules were read on 2026-12-13 from:

- Claude: [Submit a connector to the directory](https://claude.com/docs/connectors/building/submission) and the [connector pre-submission checklist](https://claude.com/docs/connectors/building/review-criteria);
- the vendored `build-mcp-app` skill's directory checklist (`.claude/skills/build-mcp-app/references/directory-checklist.md`);
- OpenAI: [Plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines) (in particular 1.3, 1.4, 4.1 and 5.1) and [Upload and submit your plugin](https://developers.openai.com/plugins/deploy/submission).

Both directories change their rules; read them again before a real submission.

## Public listing or custom connector?

| | Custom connector (today) | Public directory listing |
|---|---|---|
| Who it's for | One client, or a pilot. The client's admin adds the `/mcp` URL in Claude or ChatGPT. | Many unrelated companies who find it in the directory. |
| Review | None. | Anthropic's automated scan (Community label) and possibly a person (Verified); OpenAI's review. |
| Billing | Any arrangement: Stripe, or an invoice. | Claude: Stripe Checkout outside the chat is fine (the server never moves money). ChatGPT: **no plans, prices, upgrades or checkout links in the plugin** (OpenAI 5.1), so it runs with `UPGRADE_LINKS=not_chatgpt`. |
| What it needs | A deployed server and a sign-in. | Everything in the checklists below. |

**Recommendation for Stockroom now:** a custom connector per customer company. A public listing is worth it once Stockroom has a real product site, support and legal pages, and has run the server for real customers (OpenAI rejects "trial or demo" plugins).

## Claude Connectors Directory checklist

| Requirement | Status | Where |
|---|---|---|
| Remote server over HTTPS | ✅ ready | `https://learn-mcp-step-20.<subdomain>.workers.dev/mcp` once deployed (Streamable HTTP, stateless). A real listing should use Stockroom's own domain: "the MCP server domain should match your service". |
| OAuth 2.0 for an authenticated service | ✅ ready | Better Auth OAuth provider with Client ID Metadata Documents (steps 4 and 16); consent page lists the three scopes. |
| Every tool has a `title` and `readOnlyHint` or `destructiveHint` | ✅ ready | Checked for every tool by `test/tool-list.test.ts`; `get_my_plan` is read-only, `upgrade_plan` is not read-only, not destructive, open-world. |
| Tool names ≤ 64 characters, snake case | ✅ ready | Longest is `answer_business_question`. |
| Read and write split into separate tools | ✅ ready | No catch-all tool; every write is its own tool. |
| Narrow, accurate descriptions; no prompt-injection patterns | ✅ ready, re-check | Descriptions say what the tool does and when to use it. Re-read the billing tools: they describe the upgrade flow but must not *promote* plans. |
| Actionable errors, no bare "Internal Server Error" | ✅ ready | Every error says what happened and what to do; unexpected failures carry a reference (`withToolErrors`). |
| Reasonable response sizes | ✅ ready | Paginated lists, summaries, widget payload budgets (step 9). |
| No money transfer through a tool | ✅ ready | No tool takes payment. `upgrade_plan` only opens Stripe Checkout in the browser; the plan changes from Stripe's webhook. Answer the portal's "financial transactions" acknowledgement accordingly. |
| Allowed link URIs (for `ui/open-link`) | ⬜ to provide | The PlanUsage widget opens only this Worker's own `/billing/...` pages, which redirect to Stripe. Declare the Worker's origin. Don't list `https://checkout.stripe.com`: only origins you own may be listed. |
| Carousel screenshots for an MCP App: 3–5 PNG, ≥ 1000 px wide, the app response only, no prompt in frame, prompt text given separately | ⬜ to take | See [Screenshots](#screenshots). |
| Listing: name (≤ 100), one-liner (≤ 200), description (≤ 2,000), categories, documentation URL, privacy policy URL, support contact, icon, slug | ⬜ drafted below | Needs real URLs and an icon. |
| Public documentation by the publish date | ⬜ missing | A help page: how to connect, what each tool does, plans and limits. |
| Tested as a custom connector in Claude and with MCP Inspector | ⬜ after deploy | Step 20 checklist, prompt 7. |
| Test access for a Verified review (asked for by email; no credentials in the portal) | ⬜ planned | See [Reviewer test account](#reviewer-test-account). |

### Listing draft (Claude)

- **Name:** Stockroom
- **One-liner:** Ask about your company's orders, sales and reports, and create orders, from your Stockroom back office.
- **Description:** Stockroom connects Claude to your company's Stockroom sales data. Ask how sales are going and get a dashboard of the figures you asked for; look up orders and customers; search your sales policies; build a draft order over a conversation and submit it; run monthly and yearly sales reports in the background and approve them; and, for admins, manage members, settings and bulk imports. Every answer comes only from your own company's data, and anything that changes or deletes data asks you first. Requires a Stockroom account; your company's plan sets monthly usage limits.
- **Categories:** Business operations; Sales; Data and analytics.
- **What users need first:** a Stockroom account in a company (invited by its admin).
- **Reads or writes:** both.

## ChatGPT plugin directory checklist

| Requirement (OpenAI plugin guidelines) | Status | Notes |
|---|---|---|
| 1.2 Reliable on desktop and mobile, including UI | ⬜ test | The widgets use only the standard MCP Apps API; check each on ChatGPT mobile. |
| 1.2.d Side effects never hidden; retries safe or flagged | ✅ ready | Annotations, idempotency hints, confirmations for destructive tools. |
| 1.3 Name and description: no "MCP"/"Plugin" suffix, **no pricing, subscriptions, trials or promotions** | ✅ drafted below | The ChatGPT listing text never mentions plans or prices. |
| 1.4 Test credentials: a fully featured demo account with sample data, no sign-up or 2FA | ⬜ planned | See [Reviewer test account](#reviewer-test-account). |
| 2.1 Verified developer identity; 2.2 support contact | ⬜ missing | Stockroom's verified organization in the OpenAI Platform dashboard; a support email. |
| 4.1 Published privacy policy | ⬜ draft below | Must be published at an HTTPS URL. |
| 4.2 No restricted data (card data, credentials, health data, government IDs) | ✅ ready | No tool asks for any; card details are only ever typed on Stripe's page, never in ChatGPT. |
| **5.1 No subscription plans, no new subscriptions, no upgrade promotion, no checkout links** | ✅ ready with `UPGRADE_LINKS=not_chatgpt` | See below. |

### The ChatGPT setting: `UPGRADE_LINKS=not_chatgpt`

OpenAI 5.1 lets a plugin say that a feature isn't available on the user's current plan, but not show plans, start a subscription, promote an upgrade or link to checkout. The server keeps every limit for ChatGPT callers and only changes what it *says*:

| | Claude and other clients (`all`) | ChatGPT callers with `not_chatgpt` |
|---|---|---|
| Limits, counting, refusals | enforced | **enforced, exactly the same** |
| `get_my_plan` | plan name, price, usage, upgrade and billing buttons (admins) | usage and limits only; plan shown as "Current plan", no price, no buttons |
| Limit-reached message | what was used, when it resets, and an upgrade link or "call upgrade_plan" (admins) | what was used, when it resets, "A company admin can tell you what the company's plan includes." |
| `upgrade_plan` | listed | **not listed** for ChatGPT callers |

A caller counts as ChatGPT when its OAuth client ID (a Client ID Metadata Document URL) is on `chatgpt.com` or `openai.com` (`isChatGpt` in `src/billing/meter.ts`). For a ChatGPT-only deployment, or if that detection ever proves unreliable, use `UPGRADE_LINKS=none`, which hides upgrades for everyone. Set it in `cloudflare.config.ts` (`env.UPGRADE_LINKS`) and deploy.

What to check before submitting: connect from ChatGPT, run `get_my_plan` and hit a limit (a test company on the free plan), and confirm no plan name, price, upgrade wording or `/billing/` link appears in any answer or widget.

### Listing draft (ChatGPT)

- **Name:** Stockroom
- **Subtitle:** Your company's orders, sales and reports
- **Description:** Connect your Stockroom account to ask about your company's orders and sales, see a dashboard of the figures you ask for, search your sales policies, build and submit orders, and run sales reports. Answers come only from your own company's data, and changes ask you first.
- **Example prompts:** "How did we do last quarter?"; "Show my open orders for Northwind"; "Start this year's sales report"; "Add 10 cases of SKU-100 to my draft order".

## Reviewer test account

Neither directory accepts a sign-up or 2FA during review, and OpenAI wants a fully featured account with sample data.

1. Create a dedicated company, **Stockroom Review**, on the shared tier, seeded with the same sample data the tests use (customers, products, a year of orders, a policy document).
2. Create two users with email and password, no 2FA: `reviewer-admin@<your-domain>` (admin) and `reviewer-member@<your-domain>` (member), so reviewers can see both what members and admins may do. Give the passwords to the reviewer only through the channel the directory asks for (an email from Anthropic; OpenAI's submission form), never in a file in this repo.
3. Put the company on the **Team** plan with an owner-run SQL insert into `company_plans` (no Stripe needed), so reviewers don't hit a limit mid-review.
4. Keep a **second** review company on **Free**, for a reviewer who wants to see a limit being reached.
5. After the review, rotate both passwords and delete or reset the company.

## Screenshots

Claude wants 3–5 PNGs at least 1000 px wide, cropped to the app's response with no prompt in the frame, and the prompt for each given separately. Plan:

| # | Prompt (given separately) | What the screenshot shows |
|---|---|---|
| 1 | "How did we do last quarter compared with the one before?" | The dashboard widget: KPI cards and a chart. |
| 2 | "Show my open orders" | The orders table widget. |
| 3 | "Start a sales report for 2026" | The report progress widget, then the summary. |
| 4 | "New order for Northwind" | The order form widget. |
| 5 | "What plan are we on and how much have we used?" | The PlanUsage widget. **Claude only**: never use this one for ChatGPT. |

For this step's own checklist, also save `claude.png` and `chatgpt.png` showing a limit being reached and `get_my_plan` after a test-mode upgrade.

## Privacy policy (draft)

> **Stockroom privacy policy for the Stockroom connector.** *Draft for review by a lawyer; not legal advice.*
>
> **What we collect.** When you connect Stockroom to Claude or ChatGPT, we receive the requests your assistant makes to Stockroom's tools: the tool name, its inputs (for example a date range or an order number) and your account and company, which come from your sign-in. We store your company's business records (customers, products, orders, reports, policy documents, settings), your account (name, email, company membership and role), and usage counts per company per month. We don't receive your conversation, only the tool calls your assistant makes.
>
> **How we use it.** Only to answer those requests, to enforce your company's plan and permissions, to keep the service secure (audit logs of who called which tool, without its arguments or results), and to bill your company.
>
> **Who we share it with.** Our processors: Cloudflare (hosting, sign-in data, caches, logs), Neon (the database), Stripe (payments; card details go to Stripe directly and never reach us), and the AI assistant you chose, which receives the answers to its own requests. We don't sell data and don't use it for advertising.
>
> **Retention.** Business records: while your company's account is active, then deleted within 30 days of closing it. Audit logs: 30 days. Usage counts: the current and previous month. Billing records: as long as the law requires.
>
> **Your controls.** Disconnect the connector at any time in Claude or ChatGPT. Company admins can remove members and change settings. To export or delete your data, contact us.
>
> **Contact.** privacy@<stockroom-domain>

Check every retention figure against the real configuration (Workers Logs and Analytics Engine retention, Neon branch history) before publishing.

## Terms of service (draft)

> **Stockroom connector terms.** *Draft for review by a lawyer; not legal advice.*
>
> 1. **The service.** Stockroom gives your company's AI assistant access to your company's Stockroom data through the tools described in our documentation. Your company's admin decides who in the company may use it and with which role.
> 2. **Plans and limits.** Each company is on a plan with monthly usage limits. A call over a limit is refused and does nothing; limits reset at 00:00 UTC on the first of each month. Paid plans renew monthly through Stripe until cancelled from the billing page.
> 3. **Your data.** Your company owns its data. We process it only to provide the service, as our privacy policy describes.
> 4. **The assistant's answers.** The AI assistant you choose writes its own answers from the data our tools return. Check important figures (for example before you approve a report) against the data itself.
> 5. **Acceptable use.** Don't try to reach another company's data, get around limits or permissions, or overload the service.
> 6. **Changes and ending.** We may change these terms with 30 days' notice. Either side may end the service; your company can export its data for 30 days afterwards.
> 7. **Contact.** support@<stockroom-domain>

## What's still missing before a real submission

1. **A Stockroom domain** for the server (Claude: the MCP server's domain should match the service) and for the documentation, privacy policy and terms pages. Today the server runs on `workers.dev`.
2. **Published pages:** documentation, privacy policy and terms at HTTPS URLs, reviewed by a lawyer.
3. **Support contact** (a monitored email) and, for OpenAI, a **verified organization** in the OpenAI Platform dashboard.
4. **An icon** and the **screenshots** above.
5. **The reviewer companies and accounts**, created and seeded on the production server.
6. **Stripe in live mode** with Stockroom's business details, if Claude users are to pay. This step is test mode only, and a live key is ignored by the code on purpose: going live is a separate, reviewed change.
7. **A real deployment history:** OpenAI rejects trial or demo plugins, so list only once real companies use it.
8. **A ChatGPT check with `UPGRADE_LINKS=not_chatgpt`** (above), and a re-read of both directories' rules on the day you submit.
