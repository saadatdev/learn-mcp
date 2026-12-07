import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// The shape of an IANA name such as "UTC", "Asia/Karachi" or
// "America/Argentina/Buenos_Aires". The schema rejects obvious junk early;
// whether the zone really exists is checked in the handler, so the model gets
// a clear, recoverable error that names the bad value.
const IANA_TIME_ZONE_SHAPE = /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/;

const inputSchema = z.object({
  timezone: z
    .string()
    .min(1)
    .max(64)
    .regex(IANA_TIME_ZONE_SHAPE, "Use an IANA time zone name such as Asia/Karachi.")
    .optional()
    .describe(
      'IANA time zone name, for example "Asia/Karachi", "Europe/London" or "America/New_York". ' +
        "Leave it out to get the time in UTC.",
    ),
});

const outputSchema = z.object({
  timezone: z.string().describe("The IANA time zone the time is shown in."),
  iso: z.string().describe("The current instant in ISO 8601 format, in UTC."),
  localTime: z.string().describe("The current date and time, written out in that time zone."),
  utcOffset: z.string().describe('The zone\'s offset from UTC right now, for example "GMT+05:00".'),
});

/** True if the runtime knows this time zone (Intl throws a RangeError if not). */
function isKnownTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time, in UTC or in a given time zone. " +
        "Use this whenever the user asks what time or date it is, here or somewhere else. " +
        'Pass an IANA time zone name (for example "Asia/Karachi"); leave it out for UTC.',
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const timeZone = timezone ?? "UTC";

      if (!isKnownTimeZone(timeZone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `Unknown time zone "${timeZone}". Use an IANA name such as "Asia/Karachi", ` +
                '"Europe/London" or "America/New_York", or leave timezone out for UTC.',
            },
          ],
        };
      }

      // Read the clock inside the handler, never at module load: each call
      // must report its own time, and nothing is kept between requests.
      const now = new Date();
      const localTime = new Intl.DateTimeFormat("en-GB", {
        timeZone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      const utcOffset =
        new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
          .formatToParts(now)
          .find((part) => part.type === "timeZoneName")?.value ?? "GMT";

      const output = { timezone: timeZone, iso: now.toISOString(), localTime, utcOffset };
      return {
        content: [{ type: "text", text: `It is ${localTime} (${timeZone}, ${utcOffset}).` }],
        structuredContent: output,
      };
    },
  );
}
