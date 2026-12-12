import type { McpServer } from "@modelcontextprotocol/server";
import { type Skill, type SkillReadResult, type SkillSource, SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { readPlaybook, renderPlaybookSkill } from "../company/playbook";
import type { TenantRoute } from "../db/client";
import { SKILL_FILES } from "./skills.generated";
import { log } from "../observability/log";

// Skills over MCP (step 10): which skills a caller sees, and their files.
//
// The SDK's SkillsExtension (@modelcontextprotocol/server/ext/skills) does the
// protocol: skills/list, skills/get, the skill:// resource template that
// resources/read goes through, the capability, entry validation and the
// ttlMs/cacheScope fields. What it can't know is who may see what, so the
// SkillSource below decides that, per request, from the tenant context:
//
//   monthly-sales-review   shared: the same files for every company, no company data
//   company-playbook       the CALLER's company only, built from its row in Neon
//
// The playbook's URI carries the company (skill://stockroom/companies/<orgId>/
// company-playbook/SKILL.md) so two companies' playbooks never share a cache
// key. That ID is never used to pick a company: the source builds the one URI
// the caller may use, from the verified token, and anything else is "not served".

/** Every skill URI starts with this; the SDK registers the resource template skill://{+path}. */
export const SKILL_BASE = "skill://";
export const SHARED_SKILL = "monthly-sales-review";
export const PLAYBOOK_SKILL = "company-playbook";
export const SHARED_SKILL_PATH = `stockroom/${SHARED_SKILL}`;

/** Where a company's playbook lives. Built only from the verified orgId. */
export function playbookSkillPath(orgId: string): string {
  return `stockroom/companies/${orgId}/${PLAYBOOK_SKILL}`;
}

export function skillMdUri(path: string): string {
  return `${SKILL_BASE}${path}/SKILL.md`;
}

/**
 * Every reply about skills is private and not to be reused: the list holds the
 * caller's own playbook, so a shared cache must never hand it to someone else.
 * (This is the SDK's default too; it is spelled out because it is a decision.)
 */
export const SKILL_CACHE_HINT = { ttlMs: 0, cacheScope: "private" } as const;

/** The shared skill's files, bundled with the Worker by scripts/build-skills.ts (src/skills/monthly-sales-review/). */
export const SHARED_SKILL_FILES: Readonly<Record<string, string>> = SKILL_FILES[SHARED_SKILL];

/** One skill: its entry (what skills/list and skills/get return) and its files by URI. */
export type BuiltSkill = { name: string; entry: Skill; files: ReadonlyMap<string, string> };

async function build(name: string, path: string, files: Readonly<Record<string, string>>): Promise<BuiltSkill> {
  // skillEntry hashes every file, checks the front matter and the file list,
  // and throws if the skill breaks a rule, so a bad edit fails the tests.
  const entry = await skillEntry(path, files);
  return { name, entry, files: new Map(Object.entries(files).map(([file, text]) => [`${SKILL_BASE}${path}/${file}`, text])) };
}

export function buildSharedSkill(): Promise<BuiltSkill> {
  return build(SHARED_SKILL, SHARED_SKILL_PATH, SHARED_SKILL_FILES);
}

/** The caller's company's playbook skill, from its row in its own database. */
export async function buildPlaybookSkill(tenant: TenantRoute): Promise<BuiltSkill> {
  const text = renderPlaybookSkill(await readPlaybook(tenant));
  return build(PLAYBOOK_SKILL, playbookSkillPath(tenant.orgId), { "SKILL.md": text });
}

/** The skills this caller may use, by name. Each one is built at most once per request. */
export function callerSkills(tenant: TenantRoute) {
  let shared: Promise<BuiltSkill> | undefined;
  let playbook: Promise<BuiltSkill> | undefined;
  const get = {
    [SHARED_SKILL]: () => (shared ??= buildSharedSkill()),
    [PLAYBOOK_SKILL]: () => (playbook ??= buildPlaybookSkill(tenant)),
  } as const;
  const ownUris = {
    [skillMdUri(SHARED_SKILL_PATH)]: SHARED_SKILL,
    [skillMdUri(playbookSkillPath(tenant.orgId))]: PLAYBOOK_SKILL,
  } as const satisfies Record<string, keyof typeof get>;
  const prefixes = [
    [`${SKILL_BASE}${SHARED_SKILL_PATH}/`, SHARED_SKILL],
    [`${SKILL_BASE}${playbookSkillPath(tenant.orgId)}/`, PLAYBOOK_SKILL],
  ] as const;

  return {
    byName: (name: keyof typeof get) => get[name](),
    all: () => Promise.all([get[SHARED_SKILL](), get[PLAYBOOK_SKILL]()]),
    /** The skill whose SKILL.md is at this URI, if the caller may use it. Another company's URI is simply not here. */
    bySkillMd: (uri: string) => {
      const name = (ownUris as Record<string, keyof typeof get | undefined>)[uri];
      return name ? get[name]() : undefined;
    },
    /** The skill a file URI belongs to, if the caller may use it. */
    byFile: (uri: string) => {
      const match = prefixes.find(([prefix]) => uri.startsWith(prefix));
      return match ? get[match[1]]() : undefined;
    },
  };
}

/** The SkillSource for one request: the extension asks it, it answers for this caller only. */
export function skillSource(tenant: TenantRoute, { canRead = true }: { canRead?: boolean } = {}): SkillSource {
  // Step 16: a token without stockroom:read sees no skills and can read no skill file.
  if (!canRead) {
    log.warn({ event: "insufficient_scope", method: "skills/*", needed: "stockroom:read" });
    return { list: async () => ({ skills: [] }), get: async () => undefined, read: async () => undefined };
  }
  const skills = callerSkills(tenant);
  return {
    async list() {
      return { skills: (await skills.all()).map((skill) => skill.entry) };
    },
    async get(uri) {
      return (await skills.bySkillMd(uri))?.entry;
    },
    async read(uri): Promise<SkillReadResult | undefined> {
      const text = (await skills.byFile(uri))?.files.get(uri);
      return text === undefined ? undefined : { text, mimeType: "text/markdown" };
    },
    // No listResources: skill files stay out of resources/list (which holds the
    // same widget pages for everyone); clients find them through skills/list.
  };
}

/** Serve this caller's skills on this request's server. */
export function registerSkills(server: McpServer, tenant: TenantRoute, access: { canRead?: boolean } = {}): void {
  new SkillsExtension({ source: skillSource(tenant, access), cacheHint: SKILL_CACHE_HINT }).attach(server);
}
