import { env } from "cloudflare:workers";

// Step 17: metrics. Cloudflare already counts the Worker's requests, errors,
// CPU time and duration (Workers metrics, in the dashboard). Those can't say
// WHICH tool is slow or failing, so every tool call (and every background job)
// also writes one data point to a Workers Analytics Engine dataset, which can
// be queried with SQL (OBSERVABILITY.md has the queries):
//
//   blob1 kind       "tool" | "queue" | "workflow"
//   blob2 name       the tool, queue or job name
//   blob3 outcome    ok, error, rate_limited, ... (the audit outcome)
//   blob4 errorType  "" when it succeeded
//   blob5 tier       shared | enterprise | ""
//   double1 ms       how long it took
//   double2 count    always 1, so SUM(_sample_interval * double2) counts calls
//   index1 orgId     the company: Analytics Engine samples per index, so one
//                    busy company can't crowd the others out of the samples
//
// Only names, categories, numbers and the company ID: never arguments,
// results, user IDs or personal data. A metric is best effort: if the binding
// is missing (tests, a fresh `cf dev`) or the write fails, nothing happens.

export type MetricPoint = {
  kind: "tool" | "queue" | "workflow";
  name: string;
  outcome: string;
  errorType?: string | null;
  tier?: string;
  ms: number;
  orgId: string;
};

/** The data point exactly as it is written. Exported for tests. */
export function dataPoint(point: MetricPoint): AnalyticsEngineDataPoint {
  return {
    blobs: [point.kind, point.name, point.outcome, point.errorType ?? "", point.tier ?? ""],
    doubles: [Math.max(0, point.ms), 1],
    indexes: [point.orgId],
  };
}

/** Write one data point to the TOOL_METRICS dataset (cloudflare.config.ts). Never throws. */
export function recordMetric(point: MetricPoint): void {
  try {
    // Optional chaining: a test or local setup may run without the binding.
    env.TOOL_METRICS?.writeDataPoint(dataPoint(point));
  } catch {
    // Metrics must never break the call they measure.
  }
}
