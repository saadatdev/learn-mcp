import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { ToolState } from "./use-tool-result";

// What every widget shows before it has data, or when something went wrong.
// Messages are in role="status" or role="alert" regions so screen readers announce them.

export function Status<T>({
  connected,
  connectError,
  state,
  waiting,
  children,
}: {
  connected: boolean;
  connectError: Error | null;
  state: ToolState<T>;
  waiting: string;
  children: (data: T) => ReactNode;
}) {
  if (connectError) {
    return (
      <p className="note error" role="alert">
        This screen couldn't connect to the chat app. The text answer in the chat has the same information.
      </p>
    );
  }
  if (!connected || state.status === "waiting") {
    return (
      <p className="empty" role="status">
        {waiting}
      </p>
    );
  }
  if (state.status === "cancelled") {
    return (
      <p className="empty" role="status">
        The request was cancelled.
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <p className="note error" role="alert">
        {state.message}
      </p>
    );
  }
  return <>{children(state.data)}</>;
}

/** Mount a widget into the page's #root. */
export function mount(node: ReactNode): void {
  const root = document.getElementById("root");
  if (root) createRoot(root).render(node);
}
