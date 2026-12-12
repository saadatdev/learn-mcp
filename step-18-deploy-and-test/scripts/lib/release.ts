// Step 18: the pure part of the release helper (scripts/release.ts): reading
// what `cf workers deployments list` and `cf workers versions list` print, and
// deciding what a rollback or a gradual rollout sends to
// `cf workers deployments create`. test/release.test.ts tests these.

export type VersionShare = { version_id: string; percentage: number };
export type Deployment = { id: string; created_on: string; versions: VersionShare[]; annotations?: Record<string, string> };
export type Version = { id: string; number?: number; created_on: string; annotations?: Record<string, string> };

export class ReleaseError extends Error {}

const VERSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A Worker version ID (a UUID), checked before it goes into a command. */
export function checkVersionId(value: string | undefined, flag: string): string {
  if (!value || !VERSION_ID.test(value)) throw new ReleaseError(`${flag} must be a version ID (a UUID, from npm run release -- status <environment>).`);
  return value;
}

/**
 * The JSON cf printed. cf writes its `result_info: {...}` paging line to
 * stderr, but if the two streams are ever combined that line comes first, so
 * it is dropped before the JSON's first bracket is found.
 */
export function parseCfJson<T>(stdout: string): T {
  const text = stdout
    .split("\n")
    .filter((line) => !line.startsWith("result_info:"))
    .join("\n");
  const at = text.search(/[[{]/);
  if (at === -1) throw new ReleaseError("cf printed no JSON. Is `npx cf auth login` done, and does the Worker exist yet?");
  return JSON.parse(text.slice(at)) as T;
}

/** Newest first, whatever order the API used. */
export function newestFirst<T extends { created_on: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on));
}

/** The deployment serving traffic now (the newest), or undefined for a Worker never deployed. */
export function currentDeployment(deployments: readonly Deployment[]): Deployment | undefined {
  return newestFirst(deployments)[0];
}

/**
 * Where a rollback goes when no --to is given: the newest EARLIER deployment
 * that served one version to 100% of traffic, and whose version isn't serving
 * now. That is the last release that was fully live before this one. If the
 * current deployment is a split, this is normally its old side.
 */
export function rollbackTarget(deployments: readonly Deployment[]): string | undefined {
  const [current, ...earlier] = newestFirst(deployments);
  if (!current) return undefined;
  const serving = new Set(current.versions.map((v) => v.version_id));
  for (const deployment of earlier) {
    const [only, ...rest] = deployment.versions;
    if (only && rest.length === 0 && only.percentage === 100 && !serving.has(only.version_id)) return only.version_id;
  }
  return undefined;
}

/** One version for all traffic: a rollback, or the last step of a gradual rollout. */
export function allTrafficTo(versionId: string): VersionShare[] {
  return [{ version_id: checkVersionId(versionId, "--to"), percentage: 100 }];
}

/**
 * A gradual rollout: the new version gets `percent` of requests and the
 * version fully serving now keeps the rest. Only from a single-version
 * deployment, so a split is never split again by accident.
 */
export function gradualSplit(current: Deployment | undefined, newVersionId: string, percent: number): VersionShare[] {
  checkVersionId(newVersionId, "--new");
  if (!Number.isInteger(percent) || percent < 1 || percent > 99) throw new ReleaseError("--percent must be a whole number from 1 to 99.");
  if (!current) throw new ReleaseError("This Worker has no deployment yet. Deploy it once first (npm run deploy:<environment>).");
  const [only, ...rest] = current.versions;
  if (!only || rest.length > 0) {
    throw new ReleaseError("Traffic is already split. Finish it first: promote one version to 100% (release -- promote) or roll back.");
  }
  if (only.version_id === newVersionId) throw new ReleaseError("That version already serves all traffic.");
  return [
    { version_id: newVersionId, percentage: percent },
    { version_id: only.version_id, percentage: 100 - percent },
  ];
}

/** A one-line description of a deployment, for the terminal. */
export function describeDeployment(deployment: Deployment): string {
  const shares = deployment.versions.map((v) => `${v.version_id} ${v.percentage}%`).join(" + ");
  const why = deployment.annotations?.["workers/message"];
  return `${deployment.created_on.slice(0, 19).replace("T", " ")}  ${shares}${why ? `  (${why})` : ""}`;
}
