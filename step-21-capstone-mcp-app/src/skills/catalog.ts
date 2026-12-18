import type { McpServer } from "@modelcontextprotocol/server";
import { type Skill, type SkillReadResult, type SkillSource, SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { READ } from "../security/scopes";
import { SKILL_FILES } from "./skills.generated";
import { log } from "../observability/log";

// Skills over MCP (step 10), the first of Mission Hours' two extras (NOTES.md):
// know-how the client asked for, written once and served to every nonprofit.
//
//   board-prep            how to prepare the numbers for a board meeting
//   grant-report-numbers  the checklist of numbers a funder report needs
//
// Both are SHARED: the same files for every company, holding no company data
// (the numbers come from the tools when the skill is followed). So, unlike
// step 10's per-company playbook, nothing here depends on the caller except
// whether their token may read at all. The replies are still marked private,
// the SDK's default, because skills/list is a per-caller answer.

/** Every skill URI starts with this; the SDK registers the resource template skill://{+path}. */
export const SKILL_BASE = "skill://";
export const SKILL_NAMES = ["board-prep", "grant-report-numbers"] as const;
export type SkillName = (typeof SKILL_NAMES)[number];

export function skillPath(name: SkillName): string {
  return `missionhours/${name}`;
}

export function skillMdUri(path: string): string {
  return `${SKILL_BASE}${path}/SKILL.md`;
}

/** Never cached for anyone else (the SDK's default, spelled out because it is a decision). */
export const SKILL_CACHE_HINT = { ttlMs: 0, cacheScope: "private" } as const;

/** One skill: its entry (what skills/list and skills/get return) and its files by URI. */
export type BuiltSkill = { name: SkillName; entry: Skill; files: ReadonlyMap<string, string> };

export async function buildSkill(name: SkillName): Promise<BuiltSkill> {
  const path = skillPath(name);
  const files: Readonly<Record<string, string>> = SKILL_FILES[name];
  // skillEntry hashes every file, checks the front matter and the file list,
  // and throws if the skill breaks a rule, so a bad edit fails the tests.
  const entry = await skillEntry(path, files);
  return { name, entry, files: new Map(Object.entries(files).map(([file, text]) => [`${SKILL_BASE}${path}/${file}`, text])) };
}

/** The skills, each built at most once per request. */
export function callerSkills() {
  const built = new Map<SkillName, Promise<BuiltSkill>>();
  const get = (name: SkillName) => {
    let skill = built.get(name);
    if (!skill) built.set(name, (skill = buildSkill(name)));
    return skill;
  };
  return {
    byName: get,
    all: () => Promise.all(SKILL_NAMES.map(get)),
    /** The skill whose SKILL.md is at this URI, or undefined. */
    bySkillMd: (uri: string) => {
      const name = SKILL_NAMES.find((n) => skillMdUri(skillPath(n)) === uri);
      return name ? get(name) : undefined;
    },
    /** The skill a file URI belongs to, or undefined. */
    byFile: (uri: string) => {
      const name = SKILL_NAMES.find((n) => uri.startsWith(`${SKILL_BASE}${skillPath(n)}/`));
      return name ? get(name) : undefined;
    },
  };
}

/** The SkillSource for one request. */
export function skillSource({ canRead = true }: { canRead?: boolean } = {}): SkillSource {
  // Step 16: a token without missionhours:read sees no skills and can read no skill file.
  if (!canRead) {
    log.warn({ event: "insufficient_scope", method: "skills/*", needed: READ });
    return { list: async () => ({ skills: [] }), get: async () => undefined, read: async () => undefined };
  }
  const skills = callerSkills();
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
    // No listResources: skill files stay out of resources/list; clients find them through skills/list.
  };
}

/** Serve the skills on this request's server. */
export function registerSkills(server: McpServer, access: { canRead?: boolean } = {}): void {
  new SkillsExtension({ source: skillSource(access), cacheHint: SKILL_CACHE_HINT }).attach(server);
}
