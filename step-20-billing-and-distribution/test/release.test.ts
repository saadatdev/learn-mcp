import { describe, expect, it } from "vitest";
import { releaseGate } from "../scripts/lib/evals";
import {
  type Deployment,
  ReleaseError,
  allTrafficTo,
  checkVersionId,
  currentDeployment,
  describeDeployment,
  gradualSplit,
  parseCfJson,
  rollbackTarget,
} from "../scripts/lib/release";

// Step 18: the decisions behind `npm run release` (scripts/release.ts) and the
// eval gate in CI. A rollback must land on the last version that was fully
// live; a gradual rollout must never split traffic that is already split; and
// the gate must block a release when the eval pass rate drops.

const V1 = "11111111-1111-4111-8111-111111111111";
const V2 = "22222222-2222-4222-8222-222222222222";
const V3 = "33333333-3333-4333-8333-333333333333";

const at = (minute: number) => `2026-12-13T10:${String(minute).padStart(2, "0")}:00.000000Z`;
const full = (id: string, minute: number): Deployment => ({ id: `d-${minute}`, created_on: at(minute), versions: [{ version_id: id, percentage: 100 }] });
const split = (newer: string, older: string, percent: number, minute: number): Deployment => ({
  id: `d-${minute}`,
  created_on: at(minute),
  versions: [
    { version_id: newer, percentage: percent },
    { version_id: older, percentage: 100 - percent },
  ],
});

describe("parseCfJson", () => {
  it("reads cf's JSON, with or without its result_info line in front (stderr and stdout combined)", () => {
    const json = `{\n  "deployments": [${JSON.stringify(full(V1, 1))}]\n}\n`;
    expect(parseCfJson<{ deployments: Deployment[] }>(json).deployments).toHaveLength(1);
    // That line has its own {...}: taking the first bracket blindly would parse the paging info instead.
    const combined = `result_info: {"page":1,"per_page":10,"count":1}\n${json}`;
    expect(parseCfJson<{ deployments: Deployment[] }>(combined).deployments[0]!.versions[0]!.version_id).toBe(V1);
  });

  it("says what to do when cf printed no JSON at all", () => {
    expect(() => parseCfJson("Not signed in.")).toThrow(ReleaseError);
    expect(() => parseCfJson("Not signed in.")).toThrow(/cf auth login/);
  });
});

describe("rollbackTarget", () => {
  it("has nothing to roll back to on a first deploy", () => {
    expect(rollbackTarget([])).toBeUndefined();
    expect(rollbackTarget([full(V1, 1)])).toBeUndefined();
  });

  it("goes to the previous fully-live version, whatever order the API lists them in", () => {
    expect(rollbackTarget([full(V1, 1), full(V2, 2), full(V3, 3)])).toBe(V2);
    expect(rollbackTarget([full(V3, 3), full(V1, 1), full(V2, 2)])).toBe(V2);
  });

  it("skips earlier deployments of the version that is serving now (a redeploy of the same version)", () => {
    expect(rollbackTarget([full(V1, 1), full(V2, 2), full(V1, 3), full(V2, 4)])).toBe(V1);
    expect(rollbackTarget([full(V1, 1), full(V2, 2), full(V2, 3)])).toBe(V1);
  });

  it("during a gradual rollout, goes back to the old side of the split", () => {
    expect(rollbackTarget([full(V1, 1), split(V2, V1, 10, 2)])).toBeUndefined(); // V1 still serves 90%: promote it instead
    expect(rollbackTarget([full(V1, 1), full(V2, 2), split(V3, V2, 10, 3)])).toBe(V1);
  });

  it("never picks an earlier split as a target", () => {
    expect(rollbackTarget([full(V1, 1), split(V2, V1, 50, 2), full(V3, 3)])).toBe(V1);
  });
});

describe("allTrafficTo and gradualSplit", () => {
  it("sends all traffic to one checked version", () => {
    expect(allTrafficTo(V2)).toEqual([{ version_id: V2, percentage: 100 }]);
    expect(() => allTrafficTo("latest")).toThrow(/--to must be a version ID/);
  });

  it("splits a single-version deployment: the new version gets the percent, the old one the rest", () => {
    expect(gradualSplit(full(V1, 1), V2, 10)).toEqual([
      { version_id: V2, percentage: 10 },
      { version_id: V1, percentage: 90 },
    ]);
  });

  it("refuses a split that is already split, a version already serving, a first deploy and bad percents", () => {
    expect(() => gradualSplit(split(V2, V1, 10, 2), V3, 10)).toThrow(/already split/);
    expect(() => gradualSplit(full(V1, 1), V1, 10)).toThrow(/already serves all traffic/);
    expect(() => gradualSplit(undefined, V2, 10)).toThrow(/no deployment yet/);
    for (const bad of [0, 100, 12.5, Number.NaN, -5]) expect(() => gradualSplit(full(V1, 1), V2, bad)).toThrow(/--percent/);
    expect(() => gradualSplit(full(V1, 1), "v2", 10)).toThrow(/--new must be a version ID/);
  });

  it("knows which deployment is serving now and describes it in one line", () => {
    const current = currentDeployment([full(V1, 1), split(V2, V1, 10, 2)])!;
    expect(current.id).toBe("d-2");
    expect(describeDeployment(current)).toBe(`2026-12-13 10:02:00  ${V2} 10% + ${V1} 90%`);
  });

  it("checks version IDs strictly, so nothing else reaches the cf command", () => {
    expect(checkVersionId(V1, "--to")).toBe(V1);
    for (const bad of [undefined, "", "ABCDEF01-2345-4678-89AB-CDEF01234567", `${V1} --force`, "../../etc"]) expect(() => checkVersionId(bad, "--to")).toThrow(ReleaseError);
  });
});

describe("the eval release gate (npm run evals -- --min-pass-rate)", () => {
  it("without a minimum, blocks on any failed case (step 17's rule)", () => {
    expect(releaseGate(30, 0, undefined)).toEqual({ passRate: 1, blocked: false });
    expect(releaseGate(30, 1, undefined).blocked).toBe(true);
  });

  it("with a minimum, blocks only when the pass rate drops below it", () => {
    expect(releaseGate(30, 3, 0.9)).toEqual({ passRate: 0.9, blocked: false });
    expect(releaseGate(30, 4, 0.9).blocked).toBe(true);
    expect(releaseGate(10, 0, 1).blocked).toBe(false);
  });

  it("blocks a run that measured nothing", () => {
    expect(releaseGate(0, 0, undefined).blocked).toBe(true);
    expect(releaseGate(0, 0, 0).blocked).toBe(true);
  });
});
