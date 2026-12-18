import type { ReactNode } from "react";

// Panel: the frame around one part of a screen. A heading, then either the
// content or a short message saying why there is none. The status values are
// set from the server's result (a director-only section comes back null for
// staff), so the widget never decides on its own that a user may not see
// something: the server has already checked, and the panel shows what it was told.

export type PanelStatus = "ok" | "empty" | "not_allowed" | "unavailable";

const NOTE_CLASS: Record<Exclude<PanelStatus, "ok">, string> = {
  empty: "empty",
  not_allowed: "note warning",
  unavailable: "note error",
};

export function Panel({
  id,
  title,
  status,
  message,
  wide = false,
  children,
}: {
  id: string;
  title: string;
  status: PanelStatus;
  message: string | null;
  /** Take the full width of the dashboard grid (tables and forms). */
  wide?: boolean;
  children?: ReactNode;
}) {
  return (
    <section className={wide ? "panel wide" : "panel"} aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {status === "ok" ? (
        children
      ) : (
        <p className={NOTE_CLASS[status]} role={status === "unavailable" ? "alert" : "status"}>
          {message ?? "Nothing to show."}
        </p>
      )}
    </section>
  );
}
