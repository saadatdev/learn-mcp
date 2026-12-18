import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { MISSION_HOURS_SCOPES } from "../security/scopes";
import { isCleanText } from "../security/untrusted";
import { clientMetadataFetcher } from "./cimd-fetch";

// Better Auth's configuration, kept free of Worker-only imports so two places
// can share it:
//  - src/auth/auth.ts builds the real instance, with the D1 database;
//  - better-auth.cli.ts builds one for `npx auth generate`, which only needs
//    the plugin list to work out the database schema.

/** Where Better Auth's own endpoints live (/api/auth/oauth2/token, /api/auth/sign-in/email, ...). */
export const AUTH_BASE_PATH = "/api/auth";
/** The protected MCP endpoint. Access tokens are issued for exactly this URL. */
export const MCP_PATH = "/mcp";
/** Pages the Worker serves during sign-in (built in the next prompt). */
export const AUTH_PAGES = {
  login: "/login",
  consent: "/consent",
  chooseCompany: "/choose-company",
  /** Where an invitee accepts an invitation from invite_member (step 7). */
  acceptInvitation: "/accept-invitation",
} as const;
/** How long an invitation link works: 48 hours, Better Auth's default, said out loud. */
export const INVITATION_TTL_SECONDS = 48 * 60 * 60;
/**
 * The OAuth scopes a client may ask for: the standard OpenID Connect ones and,
 * from step 16, this server's own (src/security/scopes.ts), which say what the
 * app may do with the tools. They are published in the protected-resource
 * metadata (scopes_supported), so clients ask for them when they connect.
 */
export const OAUTH_SCOPES = ["openid", "profile", "email", "offline_access", ...MISSION_HOURS_SCOPES];

/** The longest display name accepted at sign-up. */
export const MAX_DISPLAY_NAME = 100;

/**
 * Step 16: a display name is shown to other people (list_company_members, the
 * consent page) and to their AI apps, so it must be plain single-line text:
 * no control, invisible or direction-changing characters, no markup.
 */
function refuseUnsafeName(name: unknown): void {
  if (typeof name !== "string") return;
  if (name.trim().length === 0 || name.length > MAX_DISPLAY_NAME || !isCleanText(name)) {
    throw new APIError("BAD_REQUEST", {
      message: `Use a plain name of up to ${MAX_DISPLAY_NAME} characters: no line breaks, markup, or invisible characters.`,
    });
  }
}

/** The few company (organization) operations the sign-in flow needs. */
export type CompanyStore = {
  /** IDs of every company the user belongs to, oldest membership first. */
  companiesOf(userId: string): Promise<string[]>;
  /** Create the user's personal company, with them as its admin. */
  createPersonalCompany(userId: string): Promise<void>;
};

export type AuthSettings = {
  /** The Worker's public origin, e.g. https://learn-mcp-step-21.<you>.workers.dev (BETTER_AUTH_URL). */
  baseURL: string;
  /** Signs cookies and encrypts the token-signing keys at rest (BETTER_AUTH_SECRET). */
  secret: string;
  companies: CompanyStore;
};

export function buildAuthOptions({ baseURL, secret, companies }: AuthSettings) {
  // The resource identifier (RFC 8707): every access token's audience is this
  // URL, and /mcp refuses tokens issued for anything else.
  const resource = new URL(MCP_PATH, baseURL).href;

  /** The company a user picked, or their only one; never a company they aren't in. */
  async function chosenCompany(userId: string, active: unknown): Promise<string | undefined> {
    const ids = await companies.companiesOf(userId);
    if (typeof active === "string" && ids.includes(active)) return active;
    return ids.length === 1 ? ids[0] : undefined;
  }

  return {
    appName: "Mission Hours (learn-mcp step 21)",
    baseURL,
    basePath: AUTH_BASE_PATH,
    secret,

    // Email and password: no third-party accounts or extra secrets needed.
    // There is no email service yet, so addresses aren't verified.
    emailAndPassword: { enabled: true, minPasswordLength: 10 },

    // The jwt() plugin's /token endpoint turns a browser session into a JWT.
    // MCP clients get tokens from /oauth2/token instead, so switch it off.
    disabledPaths: ["/token"],

    // Rate limits on by default, with counters in D1: Better Auth's default
    // store is the Worker's memory, which forgets between requests and isn't
    // shared across copies of the Worker.
    rateLimit: { enabled: true, storage: "database" },

    // Cloudflare puts the caller's real IP address in cf-connecting-ip; rate
    // limits are counted per address.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },

    databaseHooks: {
      // Step 16: refuse unsafe display names when an account is made or renamed.
      user: {
        create: { before: async (user) => { refuseUnsafeName(user.name); } },
        update: { before: async (user) => { refuseUnsafeName(user.name); } },
      },
      session: {
        create: {
          // Runs every time someone signs in (sign-up signs in too), before
          // the session is saved.
          //  - A user with no company yet gets their personal company now, so
          //    nobody is ever signed in without one. (A hook on user creation
          //    runs too late: the first session is already saved by then.)
          //  - The session starts in their oldest company, so the organization
          //    endpoints work without an extra "set active company" call.
          before: async (session) => {
            let ids = await companies.companiesOf(session.userId);
            if (ids.length === 0) {
              await companies.createPersonalCompany(session.userId);
              ids = await companies.companiesOf(session.userId);
            }
            return { data: { ...session, activeOrganizationId: ids[0] ?? null } };
          },
        },
      },
    },

    plugins: [
      // Signs access tokens (and ID tokens) with a key pair kept in D1, whose
      // private half is encrypted with BETTER_AUTH_SECRET. It also publishes
      // the public keys at /api/auth/jwks. The header option stops it adding a
      // JWT header to ordinary session responses, which MCP doesn't use.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (Better Auth calls them organizations), members and roles.
      // Whoever creates a company is its admin; people added later default to
      // member. These are the two roles this bootcamp uses.
      //
      // Invitations (step 7): invite_member writes the invitation row itself
      // (src/auth/members.ts) and the invitee accepts on /accept-invitation
      // through the plugin's own endpoint, which checks the invitation is
      // pending and unexpired and that the signed-in account's email matches
      // it. The server sends no email, so no address is ever verified: an
      // email-verification requirement would stop everyone. That limit, and
      // what limits the risk, is written down in TENANCY.md.
      organization({
        creatorRole: "admin",
        invitationExpiresIn: INVITATION_TTL_SECONDS,
        requireEmailVerificationOnInvitation: false,
      }),

      // The OAuth 2.1 authorization server for MCP. It serves /oauth2/authorize,
      // /oauth2/token, /oauth2/register and the discovery documents
      // (/.well-known/oauth-authorization-server/api/auth and
      // /.well-known/oauth-protected-resource/mcp).
      mcp({
        resource,
        // Pages the Worker serves (next prompt). Better Auth ships no UI.
        loginPage: AUTH_PAGES.login,
        consentPage: AUTH_PAGES.consent,
        scopes: OAUTH_SCOPES,
        // People sign in; there are no machine clients, so leave out the
        // client_credentials grant that would mint tokens with no user.
        grantTypes: ["authorization_code", "refresh_token"],

        // Dynamic Client Registration (RFC 7591), kept as the fallback the
        // 2026-07-28 spec still allows for clients that don't use Client ID
        // Metadata Documents yet (the MCP Inspector, some IDE clients).
        // Unauthenticated, because a client registers before anyone signs in.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // A registering client that leaves out application_type is treated as
        // native when its redirect is a loopback or app-scheme URL (desktop
        // tools), and as web otherwise.
        clientRegistrationDefaultApplicationType: "infer",

        // After sign-in and before consent: which company is this connection
        // for? Only asked when the user belongs to more than one.
        postLogin: {
          page: AUTH_PAGES.chooseCompany,
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const ids = await companies.companiesOf(user.id);
            if (ids.length <= 1) return false;
            // Back from the picker: accept only a company they really belong to.
            const active = session.activeOrganizationId;
            return !(isContinuation && typeof active === "string" && ids.includes(active));
          },
          // Consent, and every token from it, is tied to that company.
          consentReferenceId: async ({ user, session }) => {
            const orgId = await chosenCompany(user.id, session.activeOrganizationId);
            if (!orgId) throw new APIError("FORBIDDEN", { message: "Choose a company to connect before continuing." });
            return orgId;
          },
        },

        // Put the chosen company in the access token as org_id. The server
        // reads it from the verified token, never from tool arguments. The
        // role is NOT put in the token: it is looked up on every request, so
        // a removal or demotion takes effect at once.
        customAccessTokenClaims: ({ referenceId }) => {
          if (!referenceId) throw new APIError("FORBIDDEN", { message: "This authorization has no company." });
          return { org_id: referenceId };
        },
      }),

      // Client ID Metadata Documents: a client's ID is an HTTPS URL to its own
      // description, which this plugin downloads (with our fetcher) and checks.
      // Installing it makes discovery advertise
      // client_id_metadata_document_supported, so clients prefer it over DCR.
      cimd({
        fetchClientMetadataResource: clientMetadataFetcher({ ownHost: new URL(baseURL).hostname }),
        // Apply the extra checks MCP 2026-07-28 requires (client_name and
        // redirect_uris must be present).
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
  } satisfies BetterAuthOptions;
}
