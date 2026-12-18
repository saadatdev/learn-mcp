import { execFileSync } from "node:child_process";
import { ENVIRONMENTS, type EnvironmentName } from "../environments.ts";
import {
  type Deployment,
  ReleaseError,
  type Version,
  type VersionShare,
  allTrafficTo,
  checkVersionId,
  currentDeployment,
  describeDeployment,
  gradualSplit,
  newestFirst,
  parseCfJson,
  rollbackTarget,
} from "./lib/release.ts";

// Step 18: see and change which version of a Worker serves traffic.
//
//   npm run release -- status   staging|production
//   npm run release -- rollback staging|production [--to <version id>] [--yes]
//   npm run release -- split    staging|production --new <version id> --percent 10 [--yes]
//   npm run release -- promote  staging|production --to <version id> [--yes]
//
// The environment is always named on the command line, so a typo can never
// act on the wrong Worker (learn-mcp-step-21 or learn-mcp-step-21-staging).
//
// rollback   all traffic back to the last version that was fully live before
//            this one (or to --to). Cloudflare keeps the 100 newest versions.
// split      a gradual rollout: --percent of requests to a version uploaded
//            with `npm run versions:upload:<environment>`, the rest to the
//            version serving now.
// promote    all traffic to one version (the end of a gradual rollout).
//
// Without --yes nothing changes: it prints the plan and runs cf with
// --dry-run, so you can read the exact request first. With --yes it runs
// `cf workers deployments create`. It changes CODE only: D1, KV, Neon and
// queue messages stay as they are, which is why every migration must be
// backward compatible (RELEASE.md, "Expand, deploy, contract").
// Sign cf in first: `npx cf auth login`.

const CF = "node_modules/cf/bin/cf";

function cf(args: string[]): string {
  // Run cf with this Node directly (no shell), so no argument is ever
  // interpreted by PowerShell or bash: the versions JSON passes through intact.
  return execFileSync(process.execPath, [CF, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

function option(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
}

function environment(name: string | undefined): EnvironmentName {
  if (name !== "production" && name !== "staging") throw new ReleaseError("Say which environment: staging or production.");
  return name;
}

function deploymentsOf(worker: string): Deployment[] {
  return parseCfJson<{ deployments: Deployment[] }>(cf(["workers", "deployments", "list", "--worker", worker])).deployments ?? [];
}

function deploy(stage: EnvironmentName, versions: VersionShare[], yes: boolean): void {
  const worker = ENVIRONMENTS[stage].worker;
  const args = ["workers", "deployments", "create", "--worker", worker, "--strategy", "percentage", "--versions", JSON.stringify(versions)];
  console.log(`${yes ? "Deploying" : "Plan (dry run, nothing changes)"}: ${versions.map((v) => `${v.version_id} ${v.percentage}%`).join(" + ")} on ${worker}`);
  const out = cf(yes ? args : [...args, "--dry-run"]);
  if (yes) {
    console.log(`Done. Check it now: npm run release -- status ${stage}, then npm run smoke -- ${stage}.`);
  } else {
    console.log(out.trim());
    console.log("Run again with --yes to apply it.");
  }
}

function main(): void {
  const [command, envName, ...rest] = process.argv.slice(2);
  const stage = environment(envName);
  const worker = ENVIRONMENTS[stage].worker;
  const yes = rest.includes("--yes");

  if (command === "status") {
    const deployments = newestFirst(deploymentsOf(worker));
    const versions = newestFirst(parseCfJson<Version[]>(cf(["workers", "versions", "list", "--worker", worker, "--per-page", "5"])));
    console.log(`${worker} (${stage})`);
    console.log(`Serving now:  ${deployments[0] ? describeDeployment(deployments[0]) : "never deployed"}`);
    for (const d of deployments.slice(1, 5)) console.log(`Earlier:      ${describeDeployment(d)}`);
    console.log("Newest versions (upload time, number, ID):");
    for (const v of versions) console.log(`  ${v.created_on.slice(0, 19).replace("T", " ")}  #${v.number ?? "?"}  ${v.id}${v.annotations?.["workers/tag"] ? `  tag ${v.annotations["workers/tag"]}` : ""}`);
    const target = rollbackTarget(deployments);
    console.log(target ? `A rollback now would go to ${target}.` : "No earlier fully-deployed version to roll back to yet.");
    return;
  }
  if (command === "rollback") {
    const to = option(rest, "--to");
    const target = to ? checkVersionId(to, "--to") : rollbackTarget(deploymentsOf(worker));
    if (!target) throw new ReleaseError("No earlier fully-deployed version found. Pass --to <version id> (npm run release -- status shows them).");
    deploy(stage, allTrafficTo(target), yes);
    return;
  }
  if (command === "split") {
    const versions = gradualSplit(currentDeployment(deploymentsOf(worker)), checkVersionId(option(rest, "--new"), "--new"), Number(option(rest, "--percent")));
    deploy(stage, versions, yes);
    return;
  }
  if (command === "promote") {
    deploy(stage, allTrafficTo(checkVersionId(option(rest, "--to"), "--to")), yes);
    return;
  }
  throw new ReleaseError("Say what to do: status, rollback, split or promote (see the top of scripts/release.ts).");
}

try {
  main();
} catch (error) {
  console.error(`release: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
