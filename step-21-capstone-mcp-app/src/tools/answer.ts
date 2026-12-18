import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import { type Today, readSettings, todayFor } from "../domain/settings";

// Small helpers every Mission Hours tool shares.

/** A successful result: a short text summary for the model, and the structured data (validated by the tool's outputSchema). */
export function answer<T extends Record<string, unknown>>(text: string, structuredContent: T, _meta?: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], structuredContent, ...(_meta ? { _meta } : {}) };
}

/** The company's settings and today's date in its time zone (settings come from KV when cached). */
export async function todayOf(tenant: TenantContext, now: Date = new Date()): Promise<Today> {
  return todayFor(await readSettings(tenant), now);
}

/** The fiscal-year input every year-based tool takes. Named by the year it ends in. */
export const fiscalYearInput = z
  .number()
  .int()
  .min(2015)
  .max(2100)
  .optional()
  .describe('The fiscal year, named by the year it ENDS in: 2027 means July 2026 to June 2027. Leave it out for the current fiscal year ("this year").');

/** A program, by its name or part of it (the tool lists the real names if it doesn't match exactly one). */
export const programInput = z.string().trim().min(2).max(80).optional().describe("A program's name or part of it. Leave it out for all programs.");

/** Did the user ask about a year with no data, or one far in the future? The answer for "not found" names the year. */
export function yearNote(year: number, today: Today): string | null {
  if (year > today.currentFiscalYear) return `FY${year} hasn't started yet; the current fiscal year is FY${today.currentFiscalYear}.`;
  return null;
}

/**
 * A lookup that found nothing usable (an unknown program, funder or term),
 * returned from inside a transaction so the tool can turn it into a
 * recoverable error. A function, not an object literal, so TypeScript keeps
 * the union narrowable with `"refusal" in result`.
 */
export type Refusal = { refusal: string };
export function refuse(refusal: string): Refusal {
  return { refusal };
}
