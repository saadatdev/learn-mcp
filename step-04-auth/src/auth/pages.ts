import { env } from "cloudflare:workers";
import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { auth, authSecret } from "./auth";
import { AUTH_PAGES } from "./options";

// The three pages a person sees while connecting this server from Claude or
// ChatGPT. Better Auth ships no screens, so the Worker serves these itself.
//
//   /oauth2/authorize ──► /login ──► (/choose-company) ──► /consent ──► back to the app
//
// Better Auth sends the browser here with a SIGNED query string describing
// the app's request. Each page hands that query back (as oauth_query) when it
// calls Better Auth, which checks the signature and carries on. The pages are
// plain HTML with a little JavaScript; React arrives in step 9.
//
// Safety:
//  - Everything that came from a user or an app (names, emails, client names)
//    is HTML-escaped before it goes on a page.
//  - A Content-Security-Policy allows only this page's own script (by nonce)
//    and calls to this origin, and frame-ancestors 'none' stops another site
//    from framing the consent page to trick someone into clicking Allow.
//  - no-referrer keeps the signed query from leaking to other sites.

export function isAuthPage(pathname: string): boolean {
  return Object.values(AUTH_PAGES).some((page) => page === pathname);
}

export async function serveAuthPage(request: Request): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  }
  const { pathname } = new URL(request.url);
  if (pathname === AUTH_PAGES.login) return loginPage();
  if (pathname === AUTH_PAGES.chooseCompany) return chooseCompanyPage(request);
  return consentPage(request);
}

// ---------------------------------------------------------------- the pages

function loginPage(): Response {
  return page({
    title: "Sign in to Stockroom notes",
    body: `
      <p>Sign in to connect your AI app to your Stockroom notes. New here? Fill in your name too and choose
      <strong>Create account</strong>.</p>
      <form id="form">
        <label>Email <input name="email" type="email" autocomplete="email" required></label>
        <label>Password <input name="password" type="password" autocomplete="current-password" minlength="10" required></label>
        <label>Name <small>(new accounts only)</small> <input name="name" autocomplete="name" maxlength="100"></label>
        <div class="buttons">
          <button type="submit" name="mode" value="sign-in">Sign in</button>
          <button type="submit" name="mode" value="sign-up" class="secondary">Create account</button>
        </div>
      </form>`,
    script: `
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        const data = new FormData(form);
        const signUp = event.submitter?.value === "sign-up";
        if (signUp && !String(data.get("name") || "").trim()) return showError("Enter your name to create an account.");
        const body = { email: data.get("email"), password: data.get("password") };
        if (signUp) body.name = String(data.get("name")).trim();
        // On success Better Auth continues the app's request and answers with the next page to visit.
        const result = await post(signUp ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email", body);
        if (result) showMessage("You're signed in. Go back to your AI app and connect from there.");
      });`,
  });
}

async function chooseCompanyPage(request: Request): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return signInFirst();

  const { results: companies } = await env.AUTH_DB.prepare(
    `SELECT o.id, o.name, m.role FROM member m JOIN organization o ON o.id = m.organizationId
      WHERE m.userId = ? ORDER BY m.createdAt`,
  )
    .bind(session.user.id)
    .all<{ id: string; name: string; role: string }>();

  const options = companies
    .map(
      (company) =>
        `<li><button type="button" data-org="${escapeHtml(company.id)}">${escapeHtml(company.name)}</button>
         <small>${escapeHtml(company.role)}</small></li>`,
    )
    .join("");
  return page({
    title: "Choose a company",
    body: `
      <p>You belong to more than one company. Which one should this connection work in? Your AI app will
      only see that company's data, until you disconnect and connect again.</p>
      <ul class="choices">${options}</ul>`,
    script: `
      for (const button of document.querySelectorAll("button[data-org]")) {
        button.addEventListener("click", async () => {
          // Make it the session's active company, then let Better Auth check it and continue.
          const set = await post("/api/auth/organization/set-active", { organizationId: button.dataset.org }, false);
          if (set) await post("/api/auth/oauth2/continue", { postLogin: true });
        });
      }`,
  });
}

async function consentPage(request: Request): Promise<Response> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) return signInFirst();

  const query = new URL(request.url).search.slice(1);
  if (!(await verifyOAuthQueryParams(query, authSecret))) {
    return page({
      title: "This link has expired",
      body: "<p>This sign-in link is invalid or has expired. Go back to your AI app and connect again.</p>",
      status: 400,
    });
  }
  const params = new URLSearchParams(query);
  const clientId = params.get("client_id") ?? "";
  const scopes = (params.get("scope") ?? "").split(" ").filter(Boolean);

  const client = await auth.api.getOAuthClientPublic({ query: { client_id: clientId }, headers: request.headers }).catch(() => null);
  const appName = client?.client_name ?? "An app";
  // For a Client ID Metadata Document the ID is an https URL we downloaded the
  // app's details from, so its host says who the app really is. Any other ID
  // came from Dynamic Client Registration, where the app chose its own name:
  // anyone can register "Claude", so say the name isn't verified.
  const appHost = clientId.startsWith("https://") && URL.canParse(clientId) ? new URL(clientId).host : null;
  // Where Better Auth sends the authorization code if the person allows. It is
  // part of the signed query and was checked against the app's registered
  // redirect URIs, so this is exactly where the code will go.
  const destination = redirectDestination(params.get("redirect_uri"));

  const company = await env.AUTH_DB.prepare(`SELECT name FROM organization WHERE id = ?`)
    .bind(session.session.activeOrganizationId ?? "")
    .first<{ name: string }>();

  const scopeText: Record<string, string> = {
    openid: "Know who you are (your account ID)",
    profile: "See your name",
    email: "See your email address",
    offline_access: "Stay connected without asking you to sign in again",
  };
  const scopeList = scopes.map((scope) => `<li>${escapeHtml(scopeText[scope] ?? scope)}</li>`).join("");

  return page({
    title: "Allow access?",
    body: `
      <p><strong>${escapeHtml(appName)}</strong>${
        appHost ? ` (from <strong>${escapeHtml(appHost)}</strong>)` : " <em>(a name the app gave itself, not verified)</em>"
      }
      wants to use your Stockroom notes as <strong>${escapeHtml(session.user.email)}</strong>
      ${company ? `in <strong>${escapeHtml(company.name)}</strong>` : ""}.</p>
      <p>It will be able to:</p>
      <ul>${scopeList}<li>Read, create and delete your notes through this server's tools</li></ul>
      ${
        destination
          ? `<p>If you allow, you will be sent back to <strong>${escapeHtml(destination)}</strong>. Only allow if you started connecting from that app.</p>`
          : ""
      }
      <div class="buttons">
        <button type="button" id="allow">Allow</button>
        <button type="button" id="deny" class="secondary">Deny</button>
      </div>`,
    script: `
      allow.addEventListener("click", () => post("/api/auth/oauth2/consent", { accept: true }));
      deny.addEventListener("click", () => post("/api/auth/oauth2/consent", { accept: false }));`,
  });
}

function signInFirst(): Response {
  return page({
    title: "Please sign in first",
    body: "<p>Your sign-in has expired. Go back to your AI app and connect again.</p>",
    status: 401,
  });
}

// ---------------------------------------------------------------- helpers

/** The part of a redirect URI a person can check: the site (or, for a desktop app, its scheme and host). */
export function redirectDestination(redirectUri: string | null): string | null {
  if (!redirectUri || !URL.canParse(redirectUri)) return null;
  const url = new URL(redirectUri);
  return url.protocol === "https:" || url.protocol === "http:" ? url.host : `${url.protocol}//${url.host}`;
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** Shared by every page: POST JSON to Better Auth with the signed query, then follow its answer. */
const CLIENT_SCRIPT = `
  const form = document.getElementById("form");
  const status = document.getElementById("status");
  function showError(text) { status.className = "error"; status.textContent = text; return null; }
  function showMessage(text) { status.className = ""; status.textContent = text; }
  async function post(path, body, withQuery = true) {
    showMessage("");
    const query = location.search.slice(1);
    const response = await fetch(path, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(withQuery && query ? { ...body, oauth_query: query } : body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) return showError(data.message || data.error_description || "Something went wrong (" + response.status + "). Try again.");
    if (data.redirect && data.url) { location.href = data.url; return null; }
    return data;
  }`;

function page({ title, body, script = "", status = 200 }: { title: string; body: string; script?: string; status?: number }): Response {
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style nonce="${nonce}">
    body { font: 16px/1.5 system-ui, sans-serif; max-width: 30rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
    h1 { font-size: 1.4rem; } small { color: #59636e; }
    label { display: block; margin: 0.75rem 0; } input { display: block; width: 100%; padding: 0.5rem; box-sizing: border-box; }
    .buttons { display: flex; gap: 0.5rem; margin-top: 1rem; }
    button { padding: 0.55rem 1rem; border: 0; border-radius: 6px; background: #1f6feb; color: white; font: inherit; cursor: pointer; }
    button.secondary { background: #eaeef2; color: #1f2328; }
    .choices { list-style: none; padding: 0; } .choices li { margin: 0.5rem 0; }
    #status { min-height: 1.5rem; } #status.error { color: #cf222e; }
    @media (prefers-color-scheme: dark) { body { background: #0d1117; color: #e6edf3; } button.secondary { background: #30363d; color: #e6edf3; } }
  </style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  ${body}
  <p id="status" role="alert"></p>
  <script nonce="${nonce}">${CLIENT_SCRIPT}${script}</script>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-frame-options": "DENY",
      "content-security-policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "form-action 'none'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
      ].join("; "),
    },
  });
}
