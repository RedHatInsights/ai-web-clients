/**
 * Wire types for the MAS widget/interaction protocol.
 *
 * These events arrive on the existing `GET /session.subscribe` NDJSON stream
 * alongside the text/progress events handled by `DefaultStreamingHandler`,
 * and are also returned by `GET /session.interactions` for state restoration
 * after a reconnect or page refresh.
 *
 * This package only consumes the protocol — it never renders a widget.
 * Rendering is the UI layer's job (e.g. `@redhat-cloud-services/mas-widget-registry`
 * in a React host). `WidgetEnvelope` below is shaped to match that package's
 * `WidgetEnvelope` contract exactly, so a consumer can pass it straight
 * through without remapping fields.
 */

/** Widget data embedded in every widget-related event. */
export interface WidgetEnvelope {
  type: 'widget';
  /** Stable identifier for this widget instance within one invocation. */
  widgetId: string;
  /** Widget name resolved against the host's widget registry (e.g. 'alert', 'multiple-choice'). */
  widget: string;
  schemaVersion: string;
  /**
   * Monotonically increasing per (invocation_id, widgetId). An incoming
   * revision that is equal to or lower than the stored one must be ignored —
   * this is how snapshot replays and live-stream duplicates are deduplicated.
   */
  revision: number;
  /**
   * The widget's configuration. Named `input` on the wire (matching the
   * catalog's input/output terminology). May contain function-call
   * placeholders for fields the UI host must resolve before rendering —
   * this package does not interpret `input`, it only transports it.
   */
  input: Record<string, unknown>;
}

/** Display-only widget — does not pause the agent or require user input. */
export interface WidgetUpsertedEvent {
  type: 'widget.upserted';
  /**
   * Stable, backend-assigned identifier for this widget instance, independent
   * of `execution_id`/`invocation_id`/`widgetId`. Used to resolve `<widget
   * ref="..." />` placeholders embedded in a turn's final answer text via
   * `getWidgetsByInstanceId` — see WIDGETS.md.
   */
  instance_id: string;
  event_id: string;
  execution_id: string;
  invocation_id: string;
  node_uid: string;
  payload: WidgetEnvelope;
  interaction: null;
}

export type InteractionStatus =
  | 'pending'
  | 'answered'
  | 'expired'
  | 'cancelled';

/**
 * Identifies one pending interaction between this client and the backend.
 * The widget's own rendering layer only renders and validates; it does not
 * define or own these identifiers.
 */
export interface InteractionIdentity {
  sessionId: string;
  executionId: string;
  interactionId: string;
  revision: number;
}

/** A validated answer to a pending interaction, ready to send to the backend. */
export interface InteractionReply extends InteractionIdentity {
  answer: Record<string, unknown>;
}

export interface InteractionRequest {
  key: string;
  prompt: string;
  answer_schema: Record<string, unknown>;
  timeout_seconds: number | null;
}

export interface InteractionState {
  interaction_id: string;
  revision: number;
  status: InteractionStatus;
  request: InteractionRequest;
  expires_at: string | null;
  answer: unknown;
}

/** Input widget — the requesting agent is paused awaiting an answer. */
export interface InteractionRequestedEvent {
  type: 'interaction.requested';
  instance_id: string;
  event_id: string;
  execution_id: string;
  invocation_id: string;
  node_uid: string;
  payload: WidgetEnvelope | null;
  interaction: InteractionState;
}

/** Full-replacement status update for a previously requested interaction. */
export interface InteractionUpdatedEvent {
  type: 'interaction.updated';
  instance_id: string;
  event_id: string;
  execution_id: string;
  invocation_id: string;
  node_uid: string;
  payload: WidgetEnvelope | null;
  interaction: InteractionState;
}

/** All event types returned by GET /session.interactions and on the stream. */
export type SessionInteractionEvent =
  | WidgetUpsertedEvent
  | InteractionRequestedEvent
  | InteractionUpdatedEvent;

export interface ReplyToInteractionResponse {
  interaction_id: string;
  status: InteractionStatus;
  revision: number;
}

// ─── Type guards ────────────────────────────────────────────────────────────

export function isWidgetUpsertedEvent(
  event: unknown
): event is WidgetUpsertedEvent {
  return (event as Record<string, unknown>)?.['type'] === 'widget.upserted';
}

export function isInteractionRequestedEvent(
  event: unknown
): event is InteractionRequestedEvent {
  return (
    (event as Record<string, unknown>)?.['type'] === 'interaction.requested'
  );
}

export function isInteractionUpdatedEvent(
  event: unknown
): event is InteractionUpdatedEvent {
  return (event as Record<string, unknown>)?.['type'] === 'interaction.updated';
}

/** True for any of the three widget/interaction stream packet types. */
export function isWidgetStreamEvent(
  event: unknown
): event is SessionInteractionEvent {
  const type = (event as Record<string, unknown>)?.['type'];
  return (
    type === 'widget.upserted' ||
    type === 'interaction.requested' ||
    type === 'interaction.updated'
  );
}

// ─── Deep validation ────────────────────────────────────────────────────────
//
// The guards above only check the `type` tag — enough to route a packet, not
// enough to trust its contents. `payload`/`interaction` still arrive as
// untrusted backend JSON cast straight through to typed fields. The
// validators below are the gate `widget-store.ts` runs before ever building
// a store key or comparing a revision: a missing/non-numeric `revision`
// would compare as `false` against every later value (the entry could never
// be replaced again), and a non-string `widgetId`/`interaction_id` could
// otherwise reach a template-literal key build and throw.

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const VALID_INTERACTION_STATUSES: ReadonlySet<InteractionStatus> = new Set([
  'pending',
  'answered',
  'expired',
  'cancelled',
]);

/** Structurally validates a `WidgetEnvelope` beyond its shallow `type` tag. */
export function isValidWidgetEnvelope(
  payload: unknown
): payload is WidgetEnvelope {
  if (!isPlainObject(payload)) return false;
  return (
    payload['type'] === 'widget' &&
    isNonEmptyString(payload['widgetId']) &&
    isNonEmptyString(payload['widget']) &&
    isNonEmptyString(payload['schemaVersion']) &&
    typeof payload['revision'] === 'number' &&
    Number.isFinite(payload['revision']) &&
    isPlainObject(payload['input'])
  );
}

/** Structurally validates an `InteractionState` beyond its declared type. */
export function isValidInteractionState(
  interaction: unknown
): interaction is InteractionState {
  if (!isPlainObject(interaction)) return false;
  const status = interaction['status'];
  return (
    isNonEmptyString(interaction['interaction_id']) &&
    typeof interaction['revision'] === 'number' &&
    Number.isFinite(interaction['revision']) &&
    typeof status === 'string' &&
    VALID_INTERACTION_STATUSES.has(status as InteractionStatus)
  );
}
