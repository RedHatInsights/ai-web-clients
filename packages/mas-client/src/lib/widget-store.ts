/**
 * Pure utility functions for the widget store Map.
 *
 * The store deduplicates widget instances by composite key
 * (execution_id + invocation_id + widgetId). Display content (`envelope`) and
 * HITL interaction state (`interaction`) are versioned independently — each
 * is deduplicated against its own revision counter, since the backend
 * documents them as independent (a widget's display revision can stay at 1
 * while its interaction goes pending -> answered).
 *
 * No framework dependency here — this is transport-layer bookkeeping, not a
 * UI concern. A host application (e.g. a React chat client) owns turning
 * `StoredWidgetInstance.envelope` into an actual rendered widget.
 */

import {
  isValidInteractionState,
  isValidWidgetEnvelope,
  isWidgetStreamEvent,
} from './widget-types';
import type {
  InteractionRequestedEvent,
  InteractionState,
  InteractionUpdatedEvent,
  SessionInteractionEvent,
  WidgetEnvelope,
  WidgetUpsertedEvent,
} from './widget-types';

export interface StoredInteractionState {
  interactionId: string;
  revision: number;
  status: InteractionState['status'];
  request: InteractionState['request'];
  expiresAt: string | null;
  answer: unknown;
}

export interface StoredWidgetInstance {
  key: string;
  executionId: string;
  invocationId: string;
  widgetId: string;
  /** Display content revision (`envelope.revision`). */
  revision: number;
  /** Shape a UI host can pass directly to a widget renderer. */
  envelope: WidgetEnvelope;
  /** Present only when this widget instance is (or was) a HITL interaction. */
  interaction?: StoredInteractionState;
}

export type WidgetStore = Map<string, StoredWidgetInstance>;

export function createWidgetStore(): WidgetStore {
  return new Map();
}

function makeStoreKey(
  executionId: string,
  invocationId: string,
  widgetId: string
): string {
  return `${executionId}::${invocationId}::${widgetId}`;
}

function toStoredEnvelope(payload: WidgetEnvelope): WidgetEnvelope {
  return {
    type: 'widget',
    widgetId: payload.widgetId,
    widget: payload.widget,
    schemaVersion: payload.schemaVersion,
    revision: payload.revision,
    input: payload.input,
  };
}

function toStoredInteractionState(
  interaction: InteractionState
): StoredInteractionState {
  return {
    interactionId: interaction.interaction_id,
    revision: interaction.revision,
    status: interaction.status,
    request: interaction.request,
    expiresAt: interaction.expires_at,
    answer: interaction.answer,
  };
}

/**
 * Upserts one widget instance's display content and/or interaction state.
 * This is the single write path every event type funnels through — a plain
 * `widget.upserted` only ever carries `payload`; `interaction.requested` /
 * `interaction.updated` carry both. Each facet is revision-checked on its
 * own, so an interaction status change doesn't require a new display
 * revision (and vice versa).
 *
 * Replaces the stored instance with a new object rather than mutating the
 * existing one in place: `extractWidgetInstances` hands out these objects by
 * reference, and a caller may have already embedded a previous snapshot in
 * an emitted stream chunk (see `DefaultStreamingHandler`). Mutating in place
 * would silently change that earlier, already-delivered chunk's widget state
 * out from under it — e.g. a chunk recorded while an interaction was
 * `pending` would retroactively read as `answered` once it is.
 *
 * `executionId`/`invocationId`/`payload`/`interaction` all originate as
 * untrusted backend JSON — the wire-level type guards only check an event's
 * `type` tag, so by the time this runs, the declared TypeScript types are
 * optimistic, not verified. Everything is re-validated here, the one choke
 * point both the live stream (`DefaultStreamingHandler`) and the restore
 * path (`getSessionInteractions` + `applySessionInteractionEvents`) funnel
 * through, before a store key is built or a revision is compared: a
 * missing/non-numeric revision would otherwise compare as `false` against
 * every later value (the entry could never be replaced again), and a
 * non-string id could otherwise throw out of the template-literal key below,
 * aborting the whole stream rather than just this one bad packet. A
 * malformed packet is simply ignored — the rest of the stream is unaffected.
 *
 * Returns true if the store changed.
 */
function upsertStoreEntry(
  store: WidgetStore,
  params: {
    executionId: string;
    invocationId: string;
    payload: WidgetEnvelope | null;
    interaction?: InteractionState;
  }
): boolean {
  const { executionId, invocationId, payload, interaction } = params;
  if (!payload) return false; // nothing to key a store entry on (no widgetId)

  if (
    typeof executionId !== 'string' ||
    !executionId ||
    typeof invocationId !== 'string' ||
    !invocationId ||
    !isValidWidgetEnvelope(payload) ||
    (interaction !== undefined && !isValidInteractionState(interaction))
  ) {
    return false;
  }

  const key = makeStoreKey(executionId, invocationId, payload.widgetId);
  const existing = store.get(key);

  const hasNewEnvelope = !existing || payload.revision > existing.revision;
  const hasNewInteraction =
    !!interaction &&
    (!existing?.interaction ||
      interaction.revision > existing.interaction.revision);

  if (!hasNewEnvelope && !hasNewInteraction) return false;

  const next: StoredWidgetInstance = {
    key,
    executionId,
    invocationId,
    widgetId: payload.widgetId,
    revision: hasNewEnvelope ? payload.revision : existing!.revision,
    envelope: hasNewEnvelope ? toStoredEnvelope(payload) : existing!.envelope,
    interaction: hasNewInteraction
      ? toStoredInteractionState(interaction!)
      : existing?.interaction,
  };
  store.set(key, next);
  return true;
}

/** Applies a single `widget.upserted` event to the store. */
export function applyWidgetUpserted(
  store: WidgetStore,
  event: WidgetUpsertedEvent
): boolean {
  return upsertStoreEntry(store, {
    executionId: event.execution_id,
    invocationId: event.invocation_id,
    payload: event.payload,
  });
}

/**
 * Applies an `interaction.requested` / `interaction.updated` event.
 *
 * If `payload` is null the backend wants a generic prompt/answer-schema form
 * rendered instead of a named widget — this store leaves that a no-op, same
 * as a plain display widget with no payload: there is nothing to key a store
 * entry on.
 */
export function applyInteractionEvent(
  store: WidgetStore,
  event: InteractionRequestedEvent | InteractionUpdatedEvent
): boolean {
  return upsertStoreEntry(store, {
    executionId: event.execution_id,
    invocationId: event.invocation_id,
    payload: event.payload,
    interaction: event.interaction,
  });
}

/**
 * Applies a single stream/restore event, routing by its `type`.
 *
 * `event` is untrusted backend JSON (see `upsertStoreEntry`'s doc comment) —
 * it may be `null`/`undefined` or carry a `type` this package doesn't
 * recognize. `isWidgetStreamEvent` is checked first, before any property of
 * `event` is read, so a malformed entry is simply skipped (`false`) instead
 * of throwing (a null here would otherwise abort the whole batch in
 * `applySessionInteractionEvents`) or being misrouted into the interaction
 * branch by a permissive fallback `else`.
 */
export function applySessionInteractionEvent(
  store: WidgetStore,
  event: SessionInteractionEvent
): boolean {
  if (!isWidgetStreamEvent(event)) return false;

  switch (event.type) {
    case 'widget.upserted':
      return applyWidgetUpserted(store, event);
    case 'interaction.requested':
    case 'interaction.updated':
      return applyInteractionEvent(store, event);
  }
}

/**
 * Applies a batch of session interaction events — from GET /session.interactions
 * or buffered stream events. Returns true if any entry changed.
 */
export function applySessionInteractionEvents(
  store: WidgetStore,
  events: SessionInteractionEvent[]
): boolean {
  let changed = false;
  for (const event of events) {
    if (applySessionInteractionEvent(store, event)) changed = true;
  }
  return changed;
}

/**
 * Merges one already-deduplicated `StoredWidgetInstance` — as found in a
 * stream chunk's `additionalAttributes.widgets` — into a separate,
 * longer-lived `WidgetStore` a host owns (e.g. one spanning a whole restored
 * session rather than a single `sendMessage` turn).
 *
 * Use this, not `applySessionInteractionEvent(s)`, for that case:
 * `widgets` on a chunk are already-resolved `StoredWidgetInstance` snapshots,
 * not raw `SessionInteractionEvent` wire packets, so the `apply*Event`
 * helpers above don't accept them. Writing a live snapshot into a shared
 * store with `Map.set` directly would bypass the per-facet revision checks —
 * an older live snapshot could then clobber a newer value restored via
 * `getSessionInteractions` (e.g. an already-`answered` interaction reverting
 * to `pending`). This compares `envelope`'s revision and `interaction`'s
 * revision independently, exactly like `upsertStoreEntry`, and writes only
 * the facet that actually advanced.
 *
 * Returns true if the store changed.
 */
export function applyWidgetInstance(
  store: WidgetStore,
  instance: StoredWidgetInstance
): boolean {
  const existing = store.get(instance.key);

  const hasNewEnvelope = !existing || instance.revision > existing.revision;
  const hasNewInteraction =
    !!instance.interaction &&
    (!existing?.interaction ||
      instance.interaction.revision > existing.interaction.revision);

  if (existing && !hasNewEnvelope && !hasNewInteraction) return false;

  store.set(instance.key, {
    key: instance.key,
    executionId: instance.executionId,
    invocationId: instance.invocationId,
    widgetId: instance.widgetId,
    revision: hasNewEnvelope ? instance.revision : existing!.revision,
    envelope: hasNewEnvelope ? instance.envelope : existing!.envelope,
    interaction: hasNewInteraction
      ? instance.interaction
      : existing?.interaction,
  });
  return true;
}

/**
 * Returns widget instances from the store, optionally scoped to one
 * execution.
 *
 * Omit `executionId` (leave it `undefined`) only when the store is known to
 * hold a single execution's worth of widgets (e.g. a store scoped to one
 * `sendMessage` call). For a store spanning several executions, pass
 * `executionId` so widgets from one turn don't leak onto another — per the
 * backend's turn-mapping contract (a message's `execution_id` == event's
 * `execution_id` means "same conversation turn").
 *
 * Omitted and empty-string are deliberately NOT the same thing: omitting the
 * argument means "I don't need scoping, give me everything," while passing
 * `''` means "scope to this (unknown/missing) execution ID" — since no
 * stored instance ever has an empty `executionId` (validated upstream in
 * `upsertStoreEntry`), that correctly returns `[]` rather than silently
 * falling back to every widget in the store. Checking `executionId ===
 * undefined` (not a truthiness check) is what keeps those two cases apart.
 */
export function extractWidgetInstances(
  store: WidgetStore,
  executionId?: string
): StoredWidgetInstance[] {
  const all = Array.from(store.values());
  return executionId === undefined
    ? all
    : all.filter((instance) => instance.executionId === executionId);
}

/**
 * Extracts the unique execution IDs present across a set of persisted
 * messages carrying an `execution_id` in their metadata. Messages without one
 * are skipped — per the backend contract their widget association is
 * unknown and must not be guessed (e.g. by assigning them the session's
 * latest execution ID).
 */
export function extractMessageExecutionIds(
  messages: Array<{ metadata?: Record<string, unknown> }>
): string[] {
  const ids = new Set<string>();
  for (const message of messages) {
    const executionId = message.metadata?.['execution_id'];
    if (typeof executionId === 'string' && executionId) ids.add(executionId);
  }
  return Array.from(ids);
}
