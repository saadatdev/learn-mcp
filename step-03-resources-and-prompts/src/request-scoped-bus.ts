import type { ServerEvent, ServerEventBus } from "@modelcontextprotocol/server";

// Why this exists: Cloudflare Workers forbid one request from touching a
// stream that belongs to another request ("Cannot perform I/O on behalf of a
// different request"). The SDK's default in-memory bus delivers an event by
// calling every listener immediately, inside whichever request published it,
// so create_note's request would write to the subscriptions/listen stream of
// another request, and the runtime refuses.
//
// This bus never writes from the publisher's request. publish() only puts the
// event in each listener's queue. Each listener (one per open listen stream,
// registered inside that stream's own request) drains its queue from a timer
// that its own request created, and Workers run a timer's callback in the
// request that set it, so every stream is written only by its own request.
//
// Like the default bus, it only reaches streams open in this copy of the
// Worker: it fixes WHICH request writes, not WHERE the streams are.

/** How often each open stream checks for queued events. Also the worst-case delay. */
const DELIVERY_INTERVAL_MS = 200;

type Subscriber = { queue: ServerEvent[] };

export class RequestScopedEventBus implements ServerEventBus {
  private readonly subscribers = new Set<Subscriber>();

  subscribe(listener: (event: ServerEvent) => void): () => void {
    const subscriber: Subscriber = { queue: [] };
    this.subscribers.add(subscriber);

    // Created here, during the listening request, so it fires in that request.
    const timer = setInterval(() => {
      for (const event of subscriber.queue.splice(0)) listener(event);
    }, DELIVERY_INTERVAL_MS);

    return () => {
      clearInterval(timer);
      this.subscribers.delete(subscriber);
    };
  }

  publish(event: ServerEvent): void {
    // Runs in the publisher's request: only queue, never write.
    for (const subscriber of this.subscribers) subscriber.queue.push(event);
  }
}
