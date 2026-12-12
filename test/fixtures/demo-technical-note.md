# Migrating a queue from polling to push

A short technical note, written to exercise the layout features an agent
has to get right: a wide comparison table, headings that must not be
stranded, a code block, and a section that belongs on its own page.

## Why we moved

Polling cost us a request every two seconds per worker, and the tail
latency was dominated by the poll interval rather than by the work. Push
removed both, at the price of a reconnect story we had to write ourselves.

<!-- fw-cols: 16,30,26,28 -->

| Concern | Polling | Push | Notes |
| --- | --- | --- | --- |
| Idle cost | One request per worker every 2 s | None | The largest single saving |
| Tail latency | Up to the poll interval | Delivery time | Dominated the old p99 |
| Backpressure | Natural — the worker pulls | Must be signalled | See the flow-control section |
| Failure mode | Silent stall | Visible disconnect | Easier to alert on |
| Reconnect | Not needed | Exponential backoff | Needs a jittered cap |

## The flow-control problem

Push has no natural backpressure: a fast producer can outrun a slow
consumer and grow the queue without bound. We cap the in-flight window
and let the broker apply the pressure instead of the worker.

```js
const MAX_IN_FLIGHT = 64;

async function onMessage(message) {
  while (inFlight >= MAX_IN_FLIGHT) {
    await once(drain, 'below-window');
  }
  inFlight += 1;
  try {
    await handle(message);
  } finally {
    inFlight -= 1;
    drain.emit('below-window');
  }
}
```

## What we would do differently

The reconnect logic was the part we underestimated. Three things bit us:

1. A broker restart looked exactly like a quiet period, so the first
   version reconnected on a fixed timer and thundered the herd.
2. Jitter without a cap still produced a synchronised retry storm when
   the cap was generous.
3. Draining the in-flight window before reconnecting cost us more
   availability than the reconnect itself.

<fw-pagebreak />

## Rollout

We ran both modes for a week and compared the same three numbers: idle
request rate, p99 delivery latency, and dropped-message count. The
numbers are in the table above; the dropped-message count was zero in
both modes, which is the only reason we were comfortable switching.
