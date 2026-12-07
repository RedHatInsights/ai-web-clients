/**
 * This is the test that backs every claim made in `widget-examples.ts` and
 * in WIDGETS.md's worked example: the wire event a backend sends, the exact
 * `handleChunk` snapshot a host receives for it, what an identical replay
 * does (nothing — no duplicate), what a higher display revision does
 * (updates the same widget key), and — for the interactive half — that a
 * reply must be built from `interaction.revision`, never `envelope.revision`.
 */
import { IStreamChunk } from '@redhat-cloud-services/ai-client-common';
import { MASAdditionalAttributes } from './types';
import { MASClient } from './client';
import {
  EXAMPLE_EXECUTION_ID,
  EXAMPLE_INTERACTION_ID,
  EXAMPLE_INVOCATION_ID,
  EXAMPLE_SESSION_ID,
  EXAMPLE_WIDGET_ID,
  exampleInteractionAnsweredEvent,
  exampleInteractionReply,
  exampleInteractionRequestedEvent,
  exampleWidgetUpsertedEvent,
  exampleWidgetUpsertedReplayEvent,
  exampleWidgetUpsertedRevisionBumpEvent,
} from './widget-examples';

const mockFetch = jest.fn();

const ndjsonStream = (...events: object[]): ReadableStream<Uint8Array> => {
  const text = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(bytes);
      ctrl.close();
    },
  });
};

const completedChatState = () => ({
  ok: true,
  json: () =>
    Promise.resolve({
      messages: [],
      output: '',
      status: 'COMPLETED',
      status_message: null,
    }),
});

function widgetChunksOf(chunks: IStreamChunk<MASAdditionalAttributes>[]) {
  return chunks.filter(
    (c) => (c.additionalAttributes.widgets?.length ?? 0) > 0
  );
}

/**
 * Chunks emitted *because a widget event just changed the store*, excluding
 * the one final chunk `DefaultStreamingHandler` always sends after
 * `stream_end` (which re-attaches whatever the current widget state is,
 * `status` and all, regardless of whether this particular line changed
 * anything). This is what "did the replay produce a duplicate update?"
 * actually needs to check — the final chunk always carries `widgets` once
 * the store is non-empty, replay or not.
 */
function liveWidgetChunksOf(chunks: IStreamChunk<MASAdditionalAttributes>[]) {
  return widgetChunksOf(chunks).filter(
    (c) => c.additionalAttributes.status === undefined
  );
}

describe('widget-examples (the shared fixture, end to end)', () => {
  let client: MASClient;

  beforeEach(() => {
    mockFetch.mockReset();
    client = new MASClient({
      baseUrl: 'http://localhost:8002',
      blueprintId: 'test-blueprint',
      fetchFunction: mockFetch,
    });
  });

  it('step 1 — the wire event produces a matching handleChunk snapshot', async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ sessionId: EXAMPLE_SESSION_ID }),
      })
      .mockResolvedValueOnce({
        ok: true,
        body: ndjsonStream(exampleWidgetUpsertedEvent, { type: 'stream_end' }),
      })
      .mockResolvedValueOnce(completedChatState());

    const chunks: IStreamChunk<MASAdditionalAttributes>[] = [];
    await client.sendMessage(EXAMPLE_SESSION_ID, 'Hi', {
      stream: true,
      handleChunk: (c) => chunks.push(c),
    });

    const widgetChunk = widgetChunksOf(chunks)[0];
    expect(widgetChunk).toBeDefined();
    expect(widgetChunk.additionalAttributes.widgets).toEqual([
      {
        key: `${EXAMPLE_EXECUTION_ID}::${EXAMPLE_INVOCATION_ID}::${EXAMPLE_WIDGET_ID}`,
        executionId: EXAMPLE_EXECUTION_ID,
        invocationId: EXAMPLE_INVOCATION_ID,
        widgetId: EXAMPLE_WIDGET_ID,
        revision: 1,
        envelope: exampleWidgetUpsertedEvent.payload,
        interaction: undefined,
      },
    ]);
    expect(widgetChunk.additionalAttributes.hasPendingInteraction).toBe(false);
  });

  it('step 2 — an identical replay leaves exactly one widget, unchanged', async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ sessionId: EXAMPLE_SESSION_ID }),
      })
      .mockResolvedValueOnce({
        ok: true,
        body: ndjsonStream(
          exampleWidgetUpsertedEvent,
          exampleWidgetUpsertedReplayEvent,
          { type: 'stream_end' }
        ),
      })
      .mockResolvedValueOnce(completedChatState());

    const chunks: IStreamChunk<MASAdditionalAttributes>[] = [];
    const result = await client.sendMessage(EXAMPLE_SESSION_ID, 'Hi', {
      stream: true,
      handleChunk: (c) => chunks.push(c),
    });

    // The replay changed nothing, so it never produced a second live widget
    // chunk (the final chunk below still carries widgets, replay or not).
    expect(liveWidgetChunksOf(chunks)).toHaveLength(1);
    expect(result.additionalAttributes?.widgets).toHaveLength(1);
    expect(result.additionalAttributes?.widgets![0].revision).toBe(1);
  });

  it('step 3 — a higher display revision updates the same widget key, not a second one', async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ sessionId: EXAMPLE_SESSION_ID }),
      })
      .mockResolvedValueOnce({
        ok: true,
        body: ndjsonStream(
          exampleWidgetUpsertedEvent,
          exampleWidgetUpsertedRevisionBumpEvent,
          { type: 'stream_end' }
        ),
      })
      .mockResolvedValueOnce(completedChatState());

    const result = await client.sendMessage(EXAMPLE_SESSION_ID, 'Hi', {
      stream: true,
    });

    const widgets = result.additionalAttributes?.widgets;
    expect(widgets).toHaveLength(1); // same key — updated in place
    expect(widgets![0].key).toBe(
      `${EXAMPLE_EXECUTION_ID}::${EXAMPLE_INVOCATION_ID}::${EXAMPLE_WIDGET_ID}`
    );
    expect(widgets![0].revision).toBe(2);
    expect(widgets![0].envelope.input['options']).toEqual([
      'OpenShift Container Platform',
      'OpenShift AI',
      'Red Hat Enterprise Linux',
      'Ansible Automation Platform',
    ]);
  });

  it('steps 4-5 — a pending interaction becomes answered, with display and interaction revisions independent', async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ sessionId: EXAMPLE_SESSION_ID }),
      })
      .mockResolvedValueOnce({
        ok: true,
        body: ndjsonStream(
          exampleWidgetUpsertedEvent,
          exampleWidgetUpsertedRevisionBumpEvent,
          exampleInteractionRequestedEvent,
          exampleInteractionAnsweredEvent,
          { type: 'stream_end' }
        ),
      })
      .mockResolvedValueOnce(completedChatState());

    const chunks: IStreamChunk<MASAdditionalAttributes>[] = [];
    await client.sendMessage(EXAMPLE_SESSION_ID, 'Hi', {
      stream: true,
      handleChunk: (c) => chunks.push(c),
    });

    const pendingChunk = chunks.find(
      (c) => c.additionalAttributes.hasPendingInteraction
    );
    expect(pendingChunk).toBeDefined();
    const pendingWidget = pendingChunk!.additionalAttributes.widgets![0];

    // The display envelope and the interaction sit on deliberately DIFFERENT
    // revision counters at the moment a reply would be built: 2 vs 1.
    expect(pendingWidget.revision).toBe(2);
    expect(pendingWidget.interaction!.revision).toBe(1);
    expect(pendingWidget.interaction!.status).toBe('pending');
    expect(pendingWidget.revision).not.toBe(
      pendingWidget.interaction!.revision
    );

    const answeredChunks = widgetChunksOf(chunks);
    const finalWidget =
      answeredChunks[answeredChunks.length - 1].additionalAttributes
        .widgets![0];
    expect(finalWidget.interaction).toMatchObject({
      interactionId: EXAMPLE_INTERACTION_ID,
      status: 'answered',
      revision: 2,
      answer: { selected: 'OpenShift AI' },
    });
    // The display envelope never changed across the pending -> answered
    // transition — still revision 2, same content.
    expect(finalWidget.revision).toBe(2);

    const finalChunk = chunks[chunks.length - 1];
    expect(finalChunk.additionalAttributes.hasPendingInteraction).toBe(false);
  });

  it('a reply must use interaction.revision, never envelope.revision', async () => {
    // exampleInteractionReply is built from
    // exampleInteractionRequestedEvent.interaction.revision (1) — the
    // PENDING interaction's own revision — not the widget's display
    // revision (2, see exampleWidgetUpsertedRevisionBumpEvent). Using the
    // display revision here is the exact mistake this fixture exists to
    // make impossible to miss.
    expect(exampleInteractionReply.revision).toBe(1);
    expect(exampleInteractionRequestedEvent.payload!.revision).toBe(2);
    expect(exampleInteractionReply.revision).not.toBe(
      exampleInteractionRequestedEvent.payload!.revision
    );

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          interaction_id: EXAMPLE_INTERACTION_ID,
          status: 'answered',
          revision: 2,
        }),
    });

    const result = await client.replyToInteraction(exampleInteractionReply);

    expect(result.status).toBe('answered');
    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:8002/api/sessions/session.interaction.reply',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify(exampleInteractionReply),
      })
    );
  });
});
