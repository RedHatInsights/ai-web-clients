/**
 * One canonical, test-backed example of the widget wire protocol.
 *
 * This is the "shared fixture" referenced in WIDGETS.md: a stable, importable
 * path any host integrating `mas-client` (e.g. `astro-virtual-assistant-frontend`)
 * can link to from its own README/dev-console instead of re-deriving the
 * protocol from scratch. Every claim this file's comments make — replay
 * dedup, revision-bump updates, and which revision a reply must use — is
 * asserted by a real test in `widget-examples.spec.ts` that runs these exact
 * objects through `MASClient` end to end.
 *
 * The widget used throughout is `multiple-choice` from
 * `@redhat-cloud-services/mas-widget-registry`, with static example data
 * (`MultipleChoiceWidgetPayloadSchema` / `MultipleChoiceWidgetOutputSchema`:
 * `{ title, options }` in, `{ selected }` out) — picked because it is the
 * same widget already used as the worked example in WIDGETS.md's protocol
 * overview, and because it naturally covers both halves of the protocol: a
 * widget can be shown purely for display (`widget.upserted`) before it ever
 * becomes a question, and can later pause the agent for an answer
 * (`interaction.requested` / `interaction.updated`).
 *
 * The whole story is ONE widget instance, told in five wire events:
 *
 *   1. widget.upserted       — shown for the first time.            envelope r1
 *   2. widget.upserted       — identical replay (e.g. a stream       envelope r1
 *                               re-send after a network blip).        (no change)
 *   3. widget.upserted       — the option list grows.                envelope r2
 *   4. interaction.requested — the agent now pauses for an answer.   envelope r2 (unchanged)
 *                                                                     interaction r1 (pending)
 *   5. interaction.updated   — the person picked "OpenShift AI".     envelope r2 (unchanged)
 *                                                                     interaction r2 (answered)
 *
 * At step 4 — the moment a host builds the reply — `envelope.revision` (2)
 * and `interaction.revision` (1) are deliberately different numbers. That is
 * the one fact every integration must get right: `replyToInteraction`'s
 * `revision` is the **interaction's** revision, never the widget's display
 * revision. The two counters are independent on purpose (see
 * `widget-store.ts`) and will not usually match in a real session.
 */

import type {
  InteractionReply,
  InteractionRequestedEvent,
  InteractionUpdatedEvent,
  WidgetUpsertedEvent,
} from './widget-types';

export const EXAMPLE_SESSION_ID = 'session-example-1';
export const EXAMPLE_EXECUTION_ID = 'exec-example-1';
export const EXAMPLE_INVOCATION_ID = 'inv-example-1';
export const EXAMPLE_WIDGET_ID = 'widget-product-choice';
export const EXAMPLE_INTERACTION_ID = 'interaction-product-choice';
export const EXAMPLE_INSTANCE_ID = 'instance-product-choice';

const BASE_OPTIONS = [
  'OpenShift Container Platform',
  'OpenShift AI',
  'Red Hat Enterprise Linux',
];

const EXPANDED_OPTIONS = [...BASE_OPTIONS, 'Ansible Automation Platform'];

const EXAMPLE_TITLE = 'Which Red Hat product are you using?';

const EXAMPLE_ANSWER_SCHEMA = {
  type: 'object',
  properties: { selected: { type: 'string' } },
  required: ['selected'],
};

/** Step 1 — the widget is shown for the first time. Display-only, envelope revision 1. */
export const exampleWidgetUpsertedEvent: WidgetUpsertedEvent = {
  type: 'widget.upserted',
  instance_id: EXAMPLE_INSTANCE_ID,
  event_id: 'evt-example-1',
  execution_id: EXAMPLE_EXECUTION_ID,
  invocation_id: EXAMPLE_INVOCATION_ID,
  node_uid: 'node-example-1',
  payload: {
    type: 'widget',
    widgetId: EXAMPLE_WIDGET_ID,
    widget: 'multiple-choice',
    schemaVersion: '1.0',
    revision: 1,
    input: {
      title: EXAMPLE_TITLE,
      options: BASE_OPTIONS,
    },
  },
  interaction: null,
};

/**
 * Step 2 — the exact same packet, replayed (e.g. the backend re-sends a
 * snapshot, or a network blip causes a duplicate). Same `widgetId`, same
 * revision: must be deduplicated, not treated as a second widget.
 */
export const exampleWidgetUpsertedReplayEvent: WidgetUpsertedEvent = {
  ...exampleWidgetUpsertedEvent,
  event_id: 'evt-example-1-replay',
};

/**
 * Step 3 — a later display update to the SAME widget key: revision bumped
 * from 1 to 2, with a 4th option added. Must replace the stored instance in
 * place, not add a second entry.
 */
export const exampleWidgetUpsertedRevisionBumpEvent: WidgetUpsertedEvent = {
  ...exampleWidgetUpsertedEvent,
  event_id: 'evt-example-2',
  payload: {
    ...exampleWidgetUpsertedEvent.payload,
    revision: 2,
    input: {
      title: EXAMPLE_TITLE,
      options: EXPANDED_OPTIONS,
    },
  },
};

/**
 * Step 4 — the agent now pauses, asking the person to pick one option.
 * `payload` repeats the current display envelope UNCHANGED (still revision
 * 2 — sending the same revision again is a no-op for the display facet);
 * `interaction` is a brand new, independent counter starting at revision 1.
 */
export const exampleInteractionRequestedEvent: InteractionRequestedEvent = {
  type: 'interaction.requested',
  instance_id: EXAMPLE_INSTANCE_ID,
  event_id: 'evt-example-3',
  execution_id: EXAMPLE_EXECUTION_ID,
  invocation_id: EXAMPLE_INVOCATION_ID,
  node_uid: 'node-example-1',
  payload: exampleWidgetUpsertedRevisionBumpEvent.payload,
  interaction: {
    interaction_id: EXAMPLE_INTERACTION_ID,
    revision: 1,
    status: 'pending',
    request: {
      key: 'product-choice',
      prompt: EXAMPLE_TITLE,
      answer_schema: EXAMPLE_ANSWER_SCHEMA,
      timeout_seconds: null,
    },
    expires_at: null,
    answer: null,
  },
};

/**
 * The reply a host sends once the person picks "OpenShift AI". `revision`
 * is `exampleInteractionRequestedEvent.interaction.revision` (1) — the
 * PENDING interaction's own revision — not the widget's display revision
 * (2, see step 3/4 above). Using the display revision here is the exact
 * mistake this fixture exists to make impossible to miss.
 */
export const exampleInteractionReply: InteractionReply = {
  sessionId: EXAMPLE_SESSION_ID,
  executionId: EXAMPLE_EXECUTION_ID,
  interactionId: EXAMPLE_INTERACTION_ID,
  revision: exampleInteractionRequestedEvent.interaction.revision,
  answer: { selected: 'OpenShift AI' },
};

/**
 * Step 5 — the backend confirms the answer. `payload` still repeats the
 * same unchanged display envelope (revision 2); `interaction` advances to
 * revision 2, status `answered`, carrying the validated answer.
 */
export const exampleInteractionAnsweredEvent: InteractionUpdatedEvent = {
  type: 'interaction.updated',
  instance_id: EXAMPLE_INSTANCE_ID,
  event_id: 'evt-example-4',
  execution_id: EXAMPLE_EXECUTION_ID,
  invocation_id: EXAMPLE_INVOCATION_ID,
  node_uid: 'node-example-1',
  payload: exampleInteractionRequestedEvent.payload,
  interaction: {
    interaction_id: EXAMPLE_INTERACTION_ID,
    revision: 2,
    status: 'answered',
    request: exampleInteractionRequestedEvent.interaction.request,
    expires_at: null,
    answer: exampleInteractionReply.answer,
  },
};
