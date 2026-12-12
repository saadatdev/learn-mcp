import { exports } from "cloudflare:workers";

// Connects to the server the way Claude or ChatGPT does, with real requests:
// register a client, start /oauth2/authorize, sign in (or sign up) on the
// login page's endpoint, choose a company if asked, consent, then trade the
// code for tokens. No shortcuts, so the tests exercise the real flow.

const ORIGIN = "http://localhost";
export const RESOURCE = `${ORIGIN}/mcp`;
export const REDIRECT_URI = "https://client.example/callback";
// Step 16: plus this server's own scopes (src/security/scopes.ts), so the
// default test user's app may use every tool. A test that needs a narrower
// token passes its own scope to connect().
export const SCOPE = "openid profile email offline_access stockroom:read stockroom:write stockroom:admin";

/**
 * A made-up public IP address for one simulated person. In production
 * Cloudflare sets cf-connecting-ip to the caller's real address (a client
 * can't override it), and Better Auth rate-limits sign-ups per address, so each
 * test person needs their own or the tests trip the limit.
 */
function randomIp(): string {
  const [a, b, c] = crypto.getRandomValues(new Uint8Array(3));
  return `203.${a}.${b}.${c}`;
}

/** One request to the Worker, as a browser or an MCP client would send it. */
export function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("host", "localhost");
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers, redirect: "manual" }));
}

/** POST JSON from one of our pages: same origin, with the session cookie, asking for JSON back. */
async function postFromPage<T>(path: string, body: unknown, cookie: string | undefined, ip: string): Promise<{ data: T; response: Response }> {
  const response = await call(path, {
    method: "POST",
    headers: {
      "cf-connecting-ip": ip,
      origin: ORIGIN,
      "content-type": "application/json",
      accept: "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path} → HTTP ${response.status}: ${await response.text()}`);
  return { data: await response.json<T>(), response };
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Send a Dynamic Client Registration request; overrides replace fields of a valid public client. */
export function registrationRequest(overrides: Record<string, unknown> = {}): Promise<Response> {
  return call("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": randomIp() },
    body: JSON.stringify({
      client_name: "Test client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...overrides,
    }),
  });
}

/** Register a public client with Dynamic Client Registration, as the MCP Inspector does. */
export async function registerClient(): Promise<string> {
  const response = await registrationRequest();
  if (response.status !== 200 && response.status !== 201) {
    throw new Error(`register → HTTP ${response.status}: ${await response.text()}`);
  }
  return (await response.json<{ client_id: string }>()).client_id;
}

export type Connection = {
  accessToken: string;
  refreshToken?: string;
  /** The OpenID Connect ID token (for the app, never for /mcp). */
  idToken?: string;
  userId: string;
  /** The browser's session cookie, for follow-up calls a page would make. */
  cookie: string;
  /** Which pages the person was sent to, in order (for example ["/login", "/consent"]). */
  pages: string[];
};

export type ConnectOptions = {
  email?: string;
  password?: string;
  name?: string;
  /** Sign in to an existing account instead of creating one. */
  existing?: boolean;
  /** If the company picker appears, choose this company. */
  chooseCompany?: string;
  clientId?: string;
  /** Step 16: the scopes to ask for (default SCOPE, every scope this server has). */
  scope?: string;
  /** Called with the consent page's path and the session cookie, before the person allows. */
  onConsentPage?: (path: string, cookie: string) => Promise<void>;
};

let sharedClient: Promise<string> | undefined;

/** Run the whole connection flow and return the tokens. */
export async function connect(options: ConnectOptions = {}): Promise<Connection> {
  const email = options.email ?? `user-${crypto.randomUUID()}@example.com`;
  const password = options.password ?? "a-long-test-password";
  // An app registers once and reuses its client ID (registration is rate limited to 5 a minute).
  sharedClient ??= registerClient();
  const clientId = options.clientId ?? (await sharedClient);
  const pages: string[] = [];
  const ip = randomIp();

  // PKCE: the client keeps a secret verifier and sends only its hash.
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));

  // 1. The app sends the browser to /oauth2/authorize, which sends it on to /login.
  const authorize = await call(
    `/api/auth/oauth2/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: options.scope ?? SCOPE,
      state: "test-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: RESOURCE,
    })}`,
    // The same person's address as the rest of the flow (Better Auth rate-limits per address).
    { headers: { "cf-connecting-ip": ip } },
  );
  const loginUrl = new URL(authorize.headers.get("location") ?? "", ORIGIN);
  if (authorize.status !== 302 || loginUrl.pathname !== "/login") {
    throw new Error(`authorize → HTTP ${authorize.status} to ${loginUrl.href}: ${await authorize.text()}`);
  }
  pages.push(loginUrl.pathname);

  // 2. The login page signs the person in, handing back the signed query.
  const signIn = await postFromPage<{ url?: string; user?: { id: string } }>(
    options.existing ? "/api/auth/sign-in/email" : "/api/auth/sign-up/email",
    { email, password, ...(options.existing ? {} : { name: options.name ?? "Test User" }), oauth_query: loginUrl.search.slice(1) },
    undefined,
    ip,
  );
  const cookie = signIn.response.headers
    .getSetCookie()
    .map((header) => header.split(";")[0])
    .join("; ");
  let next = new URL(signIn.data.url ?? "", ORIGIN);

  // 3. If they belong to several companies, the picker comes next.
  if (next.pathname === "/choose-company") {
    pages.push(next.pathname);
    if (!options.chooseCompany) throw new Error("The company picker appeared but no company was chosen");
    await postFromPage("/api/auth/organization/set-active", { organizationId: options.chooseCompany }, cookie, ip);
    const continued = await postFromPage<{ url: string }>(
      "/api/auth/oauth2/continue",
      { postLogin: true, oauth_query: next.search.slice(1) },
      cookie,
      ip,
    );
    next = new URL(continued.data.url, ORIGIN);
  }

  // 4. The consent page: the person allows access. Better Auth remembers
  // consent per app, user and company, so someone reconnecting to a company
  // they already allowed goes straight back to the app with a code.
  let callback: URL;
  if (next.href.startsWith(REDIRECT_URI)) {
    callback = next;
  } else {
    if (next.pathname !== "/consent") throw new Error(`Expected the consent page, got ${next.href}`);
    pages.push(next.pathname);
    await options.onConsentPage?.(next.pathname + next.search, cookie);
    const consent = await postFromPage<{ url: string }>(
      "/api/auth/oauth2/consent",
      { accept: true, oauth_query: next.search.slice(1) },
      cookie,
      ip,
    );
    callback = new URL(consent.data.url);
  }
  const code = callback.searchParams.get("code");
  if (!code) throw new Error(`No code in the callback: ${callback.href}`);

  // 5. The app trades the code for tokens, naming this server as the resource.
  const token = await call("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: RESOURCE,
    }),
  });
  if (token.status !== 200) throw new Error(`token → HTTP ${token.status}: ${await token.text()}`);
  const tokens = await token.json<{ access_token: string; refresh_token?: string; id_token?: string }>();

  const userId = String(claimsOf(tokens.access_token).sub);
  return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token, idToken: tokens.id_token, userId, cookie, pages };
}

/** Read a JWT's claims without checking it (the server checks; tests only look). */
export function claimsOf(token: string): Record<string, unknown> {
  const payload = token.split(".")[1] ?? "";
  return JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(payload.length / 4) * 4, "=")));
}
