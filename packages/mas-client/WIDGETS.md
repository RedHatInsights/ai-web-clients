# Widget / HITL interaction support in `mas-client`

This document covers the MAS **widgets** feature: how the backend pushes
rich, interactive UI elements (and the human-in-the-loop interactions some of
them require) over the existing session stream, and what `mas-client`
specifically does — and does not do — to support it.

It mirrors the protocol design used in `uie-mas-ui`, adapted to this package's
role as the transport/infra layer shared across chat clients, not a single
React app.

## Where this fits

`mas-client` is a thin, framework-agnostic client for the MAS session API. It
has no opinion about UI frameworks and never renders anything. Its job for
widgets is the same as for everything else it does: talk to the backend,
parse the wire protocol, keep track of state, and expose that state to
whatever is consuming the client (a state manager, a React hook, another
client package) so *that* layer can decide what to render.

```
Backend (MAS)  →  mas-client (this package)  →  host app (e.g. a chat UI)
                     - parses widget/interaction            - owns rendering
                       stream packets                        (e.g. via
                     - tracks revisions, dedupes             @redhat-cloud-services/
                       replays                                mas-widget-registry)
                     - exposes fetch/reply APIs             - decides when to
                     - surfaces "a widget arrived"             call replyToInteraction
                       via additionalAttributes
```

Concretely: `astro-virtual-assistant-frontend` (or any other host) will
consume `mas-client` (directly or through `ai-client-state`), watch for
`widgets` / `hasPendingInteraction` on stream chunks, and hand the resulting
`WidgetEnvelope` to its own widget renderer. That renderer is out of scope
for this package by design.

## The protocol, in brief

Three packet types can arrive on the existing `GET /session.subscribe`
NDJSON stream, interleaved with the regular `llm_token` / `tool_calling` /
`complete` events `DefaultStreamingHandler` already understood:

| `type` | Meaning |
|---|---|
| `widget.upserted` | Display-only widget. Does not pause the agent or require an answer. |
| `interaction.requested` | The agent is paused, waiting for a human answer to a widget. |
| `interaction.updated` | Full-replacement status update for a previously requested interaction (e.g. `pending` → `answered`/`expired`/`cancelled`). |

`widget.upserted` always carries a `WidgetEnvelope` under `payload` — `{
type: 'widget', widgetId, widget, schemaVersion, revision, input }` — shaped
to match `@redhat-cloud-services/mas-widget-registry`'s own `WidgetEnvelope`
contract exactly, so a host can pass it straight into that package's
renderer without remapping fields. `interaction.requested` and
`interaction.updated` *usually* carry the same `WidgetEnvelope` under
`payload` alongside an `InteractionState` describing the pending/resolved
HITL request, but `payload` can also be `null` on those two — the backend's
way of asking for a generic prompt/answer-schema form instead of a named
widget. `widget-store.ts` does not record a null-`payload` event (there is no
`widgetId` to key an entry on), so a null-payload interaction is **not**
represented in `widgets` or `hasPendingInteraction` at all. A host that only
watches those two fields will silently miss it; handling a widget-less
interaction requires a separate path keyed off the raw
`SessionInteractionEvent.interaction` data, which is not yet implemented
anywhere in this stack.

The same three event shapes are also returned by `GET
/session.interactions`, used to restore widget state after a reconnect, page
refresh, or once a session reaches a terminal status — the live stream and
this restore path feed the same store.

Revisions matter: each widget's **display** content and its **interaction**
state are versioned independently (a widget can stay at display revision 1
while its interaction goes `pending` → `answered`). An incoming revision
that is equal to or lower than the one already stored must be ignored — this
is how snapshot replays and live-stream duplicates get deduplicated.

### Answering an interaction

Once a host's widget renderer validates the user's answer, it hands back a
ready `InteractionReply`:

```
{ sessionId, executionId, interactionId, revision, answer }
```

`mas-client` does not validate `answer` against the widget's schema — that
validation belongs to the widget renderer, which owns the per-widget
contracts. `mas-client`'s job is just to ship the reply:

```
POST /session.interaction.reply  →  replyToInteraction(reply)
```

## Worked example: one widget, start to finish

[`src/lib/widget-examples.ts`](src/lib/widget-examples.ts) is a stable,
importable fixture — the **one shared example** any host integrating
`mas-client` (e.g. `astro-virtual-assistant-frontend`) can link to directly
instead of re-deriving the protocol from scratch. It is exported from the
package (`import { exampleWidgetUpsertedEvent, ... } from
'@redhat-cloud-services/mas-client'`), and every claim below is asserted by a
real test in [`src/lib/widget-examples.spec.ts`](src/lib/widget-examples.spec.ts)
that runs these exact objects through `MASClient` end to end — if this table
ever drifts from reality, that test fails.

It tells one continuous story for a single `multiple-choice` widget instance
(`widgetId: 'widget-product-choice'`), using static example data — "Which Red
Hat product are you using?" with three options — across five wire events:

| Step | Event (`type`) | `envelope.revision` | `interaction` | What it proves |
|---|---|---|---|---|
| 1 | `widget.upserted` | 1 | — | The wire event (`exampleWidgetUpsertedEvent`) and the exact `StoredWidgetInstance` a host sees in `handleChunk`'s `additionalAttributes.widgets`. |
| 2 | `widget.upserted` (`exampleWidgetUpsertedReplayEvent`) | 1 *(unchanged)* | — | An identical replay is deduplicated: still exactly one widget, no new live chunk. |
| 3 | `widget.upserted` (`exampleWidgetUpsertedRevisionBumpEvent`) | 2 | — | A higher display revision updates the *same* widget key (same `key`), not a second entry — now with a 4th option. |
| 4 | `interaction.requested` (`exampleInteractionRequestedEvent`) | 2 *(unchanged)* | revision **1**, `pending` | The agent pauses. `payload` repeats the current envelope unchanged; `interaction` is a brand-new, independent counter. |
| 5 | `interaction.updated` (`exampleInteractionAnsweredEvent`) | 2 *(unchanged)* | revision **2**, `answered` | The person's answer (`{ selected: 'OpenShift AI' }`) resolves the interaction — the display envelope never changes. |

Step 4 is the one fact every integration must get right: at the moment a
host builds a reply, `envelope.revision` is **2** and `interaction.revision`
is **1** — deliberately different numbers, because they are independent
counters (see "Revisions matter" above) and will not usually match in a real
session. `exampleInteractionReply` is the correct reply, built from
`exampleInteractionRequestedEvent.interaction.revision`:

```typescript
export const exampleInteractionReply: InteractionReply = {
  sessionId: EXAMPLE_SESSION_ID,
  executionId: EXAMPLE_EXECUTION_ID,
  interactionId: EXAMPLE_INTERACTION_ID,
  revision: exampleInteractionRequestedEvent.interaction.revision, // 1 — not envelope.revision (2)
  answer: { selected: 'OpenShift AI' },
};
```

Sending `envelope.revision` (2) instead would be rejected by the backend as
stale/mismatched — it refers to the display content, not the pending
interaction being answered.

## What was added to this codebase

| File | What it adds |
|---|---|
| `src/lib/widget-types.ts` | The wire types: `WidgetEnvelope`, `WidgetUpsertedEvent`, `InteractionState`/`InteractionRequest`, `InteractionIdentity`/`InteractionReply`, `InteractionRequestedEvent`/`InteractionUpdatedEvent`, `SessionInteractionEvent` (the union), `ReplyToInteractionResponse`, shallow type guards (`isWidgetUpsertedEvent`, `isInteractionRequestedEvent`, `isInteractionUpdatedEvent`, `isWidgetStreamEvent`), and deep structural validators (`isValidWidgetEnvelope`, `isValidInteractionState`) that check IDs/revision/`input` shape beyond the `type` tag. Every event also carries a stable `instance_id`, used by `getWidgetsByInstanceId` below. |
| `src/lib/widget-store.ts` | A pure, framework-agnostic `Map`-based store that applies stream/restore events, deduplicates by revision (display and interaction tracked independently), and extracts widget instances — optionally scoped to one `executionId` so widgets from one conversation turn don't leak onto another. Runs every event through the validators above before touching the store, so a malformed packet is dropped rather than corrupting state or crashing the stream. Also exports `applyWidgetInstance`, the revision-safe way to fold a `StoredWidgetInstance` straight from a stream chunk into a separately-owned `WidgetStore`. No React, no rendering — importable by any host. |
| `src/lib/widget-examples.ts` | The shared, test-backed fixture from the worked example above — a stable path any host can import or link to. |
| `src/lib/types.ts` | `MASAdditionalAttributes` gained two fields: `widgets?: StoredWidgetInstance[]` and `hasPendingInteraction?: boolean`. |
| `src/lib/client.ts` | New `MASClient` methods: `getSessionInteractions(sessionId, executionId?)` (`GET /api/sessions/session.interactions`), `getWidgetsByInstanceId(instanceIds)` (same endpoint, keyed by `instanceId` instead, no `sessionId` required, auto-batched at 100 ids/request), and `replyToInteraction(reply)` (`POST /api/sessions/session.interaction.reply`). |
| `src/lib/default-streaming-handler.ts` | The NDJSON loop now recognizes widget/interaction packets separately from the existing `StreamEventType` union, applies them to a per-turn `WidgetStore`, and merges `widgets` / `hasPendingInteraction` into **every** emitted chunk's `additionalAttributes` (same pattern already used for `activeAgents`). The text stream is never paused for a widget/interaction event — the agent may keep emitting tokens until the backend itself decides to pause. |
| `src/lib/index.ts` | Exports the new modules. |

Nothing about `sendMessage`'s public signature changed — widgets are purely
additive data riding on the existing `additionalAttributes` channel that
`ai-client-state` already forwards to subscribers.

## Using it

### Watching for widgets during a live turn

```typescript
import { MASClient, MASAdditionalAttributes } from '@redhat-cloud-services/mas-client';
import { IStreamChunk } from '@redhat-cloud-services/ai-client-common';

const client = new MASClient({ baseUrl, blueprintId });

await client.sendMessage(conversationId, 'Which product are you using?', {
  stream: true,
  handleChunk: (chunk: IStreamChunk<MASAdditionalAttributes>) => {
    if (chunk.additionalAttributes.widgets?.length) {
      // A widget/interaction packet arrived — render is expected.
      renderWidgets(chunk.additionalAttributes.widgets);
    }
    if (chunk.additionalAttributes.hasPendingInteraction) {
      // The agent is paused awaiting a reply — e.g. disable the composer.
    }
  },
});
```

`widgets` is only present once at least one widget/interaction packet has
arrived on that turn — an ordinary text-only turn never gets the field at
all, so existing consumers that ignore `additionalAttributes.widgets` see no
change in behavior.

### Replying to a pending interaction

```typescript
await client.replyToInteraction({
  sessionId: conversationId,
  executionId: widget.executionId,
  interactionId: widget.interaction!.interactionId,
  revision: widget.interaction!.revision,
  answer: { selected: 'OpenShift Container Platform' },
});
```

Replies are idempotent while the execution still accepts them — retrying
with the exact same body on a network error/5xx is safe. A `409` means the
answer was invalid, the request is stale/resolved, or the execution ended;
refetch saved state with `getSessionInteractions` rather than retrying
blindly.

### Restoring widget state after a reconnect

```typescript
import {
  createWidgetStore,
  applySessionInteractionEvents,
  extractWidgetInstances,
} from '@redhat-cloud-services/mas-client';

const store = createWidgetStore();

// Guard BEFORE calling getSessionInteractions: omitting `executionId`
// fetches the session's CURRENT run, not "no run in particular" — the wrong
// scope for a specific historical reply whose own execution ID isn't known.
// Skip that reply's widgets rather than fetch (and misattribute) the
// current run's.
if (executionId) {
  const events = await client.getSessionInteractions(sessionId, executionId);
  applySessionInteractionEvents(store, events);
}

// Same reasoning applies to extractWidgetInstances: omitting its
// `executionId` returns every widget in the store, while passing `''`
// correctly returns `[]` — neither is a substitute for checking first.
const widgets = executionId ? extractWidgetInstances(store, executionId) : [];
```

### Rendering `<widget ref="..." revision="N" />` tags in a finished answer

A turn's final answer text can embed placeholders like
`<widget ref="550e8400-e29b-51d4-a716-446655440000" revision="1" />` on their
own line — a `instance_id`/`payload.revision` pair identifying a widget shown
earlier in that same turn. Resolve them with `getWidgetsByInstanceId`, which
hits the same `/api/sessions/session.interactions` endpoint as
`getSessionInteractions` but by stable instance id, with **no `sessionId`
required**:

```typescript
const refs = ['550e8400-e29b-51d4-a716-446655440000', '550e8400-e29b-51d4-a716-446655440001'];
const events = await client.getWidgetsByInstanceId(refs);

const byRef = new Map(events.map((event) => [event.instance_id, event]));
// Match tag `ref` -> event.instance_id, tag `revision` -> payload.revision.
// If the exact revision isn't present, render "Widget unavailable" in place
// of the tag and keep the surrounding text.
```

Ids are deduplicated and batched in groups of up to 100 per request
automatically — a caller with more than 100 unique refs across a long chat
history does not need to chunk them itself.

### Merging live widgets into that same shared store

A host that needs widget state across more than one `sendMessage` call (e.g.
restoring a whole session's worth of turns) owns its own long-lived
`WidgetStore` and feeds it from both `getSessionInteractions` above and the
live `widgets` it reads off stream chunks — `DefaultStreamingHandler`'s
internal store is scoped to a single turn, the same way `activeAgents`
already is.

The two feeds carry different shapes, though: `getSessionInteractions`
returns raw `SessionInteractionEvent` wire packets (for
`applySessionInteractionEvents`), while a chunk's `widgets` are already
resolved `StoredWidgetInstance` snapshots. Don't write those snapshots into
the shared store with `Map.set` directly — that bypasses the per-facet
revision checks, and an older live snapshot can then clobber a newer
restored facet (for example, a restored `answered` interaction reverting to
`pending`). Use `applyWidgetInstance`, which runs the same revision-aware
merge `upsertStoreEntry` uses internally — comparing `envelope.revision` and
`interaction.revision` independently and writing only the facet that
actually advanced:

```typescript
import {
  applyWidgetInstance,
  MASAdditionalAttributes,
} from '@redhat-cloud-services/mas-client';
import { IStreamChunk } from '@redhat-cloud-services/ai-client-common';

// `store` is the same long-lived WidgetStore seeded via
// getSessionInteractions above.
await client.sendMessage(conversationId, 'Which version?', {
  stream: true,
  handleChunk: (chunk: IStreamChunk<MASAdditionalAttributes>) => {
    chunk.additionalAttributes.widgets?.forEach((instance) => {
      applyWidgetInstance(store, instance);
    });
  },
});
```

## What is intentionally *not* here

- **No rendering.** No `WidgetRenderer`, no React, no widget catalog. That is
  `@redhat-cloud-services/mas-widget-registry`'s job in a UI host.
- **No function-call resolution.** Some widgets' `input` fields can be a
  `{ function, args }` placeholder the backend wants resolved client-side
  before rendering (see `uie-mas-ui`'s `widget-function-calls.ts`). Detecting
  and resolving those placeholders is a UI-host concern — `mas-client`
  transports `input` opaquely and never interprets it.
- **No answer-schema validation.** The widget renderer validates the user's
  answer against the widget's own `outputSchema` before ever calling back;
  `mas-client` ships whatever `InteractionReply` it's given.

## Tests

See `src/lib/widget-store.spec.ts` for the store's dedup/revision/validation
behavior, `src/lib/widget-examples.spec.ts` for the worked example above run
end to end through `MASClient`, and the `sendMessage (streaming) — widgets`
and `getSessionInteractions` / `getWidgetsByInstanceId` / `replyToInteraction`
blocks in `src/lib/mas-client.spec.ts` for the client and streaming-handler
integration.
