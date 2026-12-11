import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { buildAuthOptions, type CompanyStore } from "./options";
import { requireStrongSecret } from "./secret";

// The one Better Auth instance, created when the Worker starts. `env` from
// cloudflare:workers is available at module level, so the D1 binding and the
// secrets can be read here. The instance holds configuration only: users,
// sessions, clients and keys are always read from D1.

/**
 * The checked secret. If it is missing, short or a placeholder, the Worker
 * fails at startup with a message saying how to fix it, instead of running
 * with forgeable sessions. The sign-in pages use it to check the signed query.
 */
export const authSecret = requireStrongSecret(env.BETTER_AUTH_SECRET);

/** Company lookups and writes, through Better Auth's own database adapter and API. */
const companies: CompanyStore = {
  async companiesOf(userId) {
    const { adapter } = await auth.$context;
    const rows = await adapter.findMany<{ organizationId: string }>({
      model: "member",
      where: [{ field: "userId", value: userId }],
      sortBy: { field: "createdAt", direction: "asc" },
    });
    return rows.map((row) => row.organizationId);
  },

  async createPersonalCompany(userId) {
    const { internalAdapter } = await auth.$context;
    const user = await internalAdapter.findUserById(userId);
    if (!user) throw new Error(`Cannot create a company for unknown user ${userId}`);
    // A slug must be unique: the user ID makes it so.
    await auth.api.createOrganization({
      body: {
        name: `${user.name.trim() || user.email} (personal)`,
        slug: `personal-${user.id.toLowerCase()}`,
        // Server-side only: create it for this user without their session.
        userId: user.id,
      },
    });
  },
};

export const auth = betterAuth({
  ...buildAuthOptions({
    baseURL: env.BETTER_AUTH_URL,
    secret: authSecret,
    companies,
  }),
  // D1 is passed straight in: Better Auth's built-in Kysely adapter
  // recognises the binding and speaks D1's API.
  database: env.AUTH_DB,
});
