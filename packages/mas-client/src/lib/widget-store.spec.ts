import {
  applyInteractionEvent,
  applySessionInteractionEvents,
  applyWidgetInstance,
  applyWidgetUpserted,
  createWidgetStore,
  extractMessageExecutionIds,
  extractWidgetInstances,
} from './widget-store';
import type {
  InteractionRequestedEvent,
  InteractionUpdatedEvent,
  WidgetUpsertedEvent,
} from './widget-types';

const widgetUpserted = (
  overrides: Partial<WidgetUpsertedEvent> = {}
): WidgetUpsertedEvent => ({
  type: 'widget.upserted',
  instance_id: 'instance-1',
  event_id: 'evt-1',
  execution_id: 'exec-1',
  invocation_id: 'inv-1',
  node_uid: 'node-1',
  payload: {
    type: 'widget',
    widgetId: 'w1',
    widget: 'alert',
    schemaVersion: '1',
    revision: 1,
    input: { message: 'hi' },
  },
  interaction: null,
  ...overrides,
});

const interactionRequested = (
  overrides: Partial<InteractionRequestedEvent> = {}
): InteractionRequestedEvent => ({
  type: 'interaction.requested',
  instance_id: 'instance-2',
  event_id: 'evt-2',
  execution_id: 'exec-1',
  invocation_id: 'inv-1',
  node_uid: 'node-1',
  payload: {
    type: 'widget',
    widgetId: 'w2',
    widget: 'multiple-choice',
    schemaVersion: '1',
    revision: 1,
    input: { title: 'Pick one' },
  },
  interaction: {
    interaction_id: 'int-1',
    revision: 1,
    status: 'pending',
    request: {
      key: 'choice',
      prompt: 'Pick one',
      answer_schema: {},
      timeout_seconds: null,
    },
    expires_at: null,
    answer: null,
  },
  ...overrides,
});

describe('widget-store', () => {
  describe('applyWidgetUpserted', () => {
    it('inserts a new widget instance and reports a change', () => {
      const store = createWidgetStore();
      const changed = applyWidgetUpserted(store, widgetUpserted());

      expect(changed).toBe(true);
      expect(store.size).toBe(1);
      const instance = extractWidgetInstances(store)[0];
      expect(instance.widgetId).toBe('w1');
      expect(instance.envelope.input).toEqual({ message: 'hi' });
    });

    it('ignores a duplicate/stale revision', () => {
      const store = createWidgetStore();
      applyWidgetUpserted(store, widgetUpserted());

      const changed = applyWidgetUpserted(
        store,
        widgetUpserted({
          payload: {
            type: 'widget',
            widgetId: 'w1',
            widget: 'alert',
            schemaVersion: '1',
            revision: 1,
            input: { message: 'stale replay' },
          },
        })
      );

      expect(changed).toBe(false);
      expect(extractWidgetInstances(store)[0].envelope.input).toEqual({
        message: 'hi',
      });
    });

    it('applies a higher revision as an update', () => {
      const store = createWidgetStore();
      applyWidgetUpserted(store, widgetUpserted());

      const changed = applyWidgetUpserted(
        store,
        widgetUpserted({
          payload: {
            type: 'widget',
            widgetId: 'w1',
            widget: 'alert',
            schemaVersion: '1',
            revision: 2,
            input: { message: 'updated' },
          },
        })
      );

      expect(changed).toBe(true);
      expect(extractWidgetInstances(store)[0].revision).toBe(2);
      expect(extractWidgetInstances(store)[0].envelope.input).toEqual({
        message: 'updated',
      });
    });

    it('does not mutate a previously extracted instance when a later update arrives', () => {
      // extractWidgetInstances hands out store entries by reference. A caller
      // may have already embedded one of these in an emitted stream chunk —
      // a later update must not retroactively change that earlier snapshot.
      const store = createWidgetStore();
      applyWidgetUpserted(store, widgetUpserted());
      const firstSnapshot = extractWidgetInstances(store)[0];

      applyWidgetUpserted(
        store,
        widgetUpserted({
          payload: {
            type: 'widget',
            widgetId: 'w1',
            widget: 'alert',
            schemaVersion: '1',
            revision: 2,
            input: { message: 'updated' },
          },
        })
      );

      expect(firstSnapshot.revision).toBe(1);
      expect(firstSnapshot.envelope.input).toEqual({ message: 'hi' });
      expect(extractWidgetInstances(store)[0].revision).toBe(2);
    });

    it('rejects a malformed input rather than storing or crashing', () => {
      const store = createWidgetStore();
      const changed = applyWidgetUpserted(
        store,
        widgetUpserted({
          payload: {
            type: 'widget',
            widgetId: 'w1',
            widget: 'alert',
            schemaVersion: '1',
            revision: 1,
            input: null as unknown as Record<string, unknown>,
          },
        })
      );

      expect(changed).toBe(false);
      expect(store.size).toBe(0);
    });

    it('rejects a non-numeric revision instead of storing an entry that can never be replaced', () => {
      const store = createWidgetStore();
      const changed = applyWidgetUpserted(
        store,
        widgetUpserted({
          payload: {
            type: 'widget',
            widgetId: 'w1',
            widget: 'alert',
            schemaVersion: '1',
            revision: undefined as unknown as number,
            input: {},
          },
        })
      );

      expect(changed).toBe(false);
      expect(store.size).toBe(0);
    });

    it('rejects a widgetId that is not a string instead of risking a key-building crash', () => {
      const store = createWidgetStore();
      const hostileWidgetId = {
        toString: null,
        valueOf: null,
      } as unknown as string;

      expect(() =>
        applyWidgetUpserted(
          store,
          widgetUpserted({
            payload: {
              type: 'widget',
              widgetId: hostileWidgetId,
              widget: 'alert',
              schemaVersion: '1',
              revision: 1,
              input: {},
            },
          })
        )
      ).not.toThrow();
      expect(store.size).toBe(0);
    });

    it('rejects an event with a non-string executionId/invocationId', () => {
      const store = createWidgetStore();
      const changed = applyWidgetUpserted(
        store,
        widgetUpserted({ execution_id: '' })
      );

      expect(changed).toBe(false);
      expect(store.size).toBe(0);
    });
  });

  describe('applyInteractionEvent', () => {
    it('tracks interaction state independently of the display revision', () => {
      const store = createWidgetStore();
      applyInteractionEvent(store, interactionRequested());

      const instance = extractWidgetInstances(store)[0];
      expect(instance.interaction).toMatchObject({
        interactionId: 'int-1',
        status: 'pending',
        revision: 1,
      });
      // Simulates a host that embedded this snapshot in an already-emitted
      // stream chunk (e.g. DefaultStreamingHandler's `widgets` array).
      const pendingSnapshot = instance;

      // A status transition (pending -> answered) with the *same* display
      // revision must still be picked up, since each facet is versioned on
      // its own.
      const { type: _type, ...rest } = interactionRequested({
        interaction: {
          interaction_id: 'int-1',
          revision: 2,
          status: 'answered',
          request: {
            key: 'choice',
            prompt: 'Pick one',
            answer_schema: {},
            timeout_seconds: null,
          },
          expires_at: null,
          answer: { selected: 'A' },
        },
      });
      const updatedEvent: InteractionUpdatedEvent = {
        ...rest,
        type: 'interaction.updated',
      };
      const changed = applyInteractionEvent(store, updatedEvent);

      expect(changed).toBe(true);
      const updated = extractWidgetInstances(store)[0];
      expect(updated.interaction).toMatchObject({
        status: 'answered',
        revision: 2,
        answer: { selected: 'A' },
      });
      // Display revision untouched by the interaction-only update.
      expect(updated.revision).toBe(1);
      // The earlier, already-"emitted" snapshot must still read pending —
      // the update must not have mutated it in place.
      expect(pendingSnapshot.interaction).toMatchObject({
        status: 'pending',
        revision: 1,
      });
    });

    it('is a no-op when payload is null (widget-less interaction, not yet supported)', () => {
      const store = createWidgetStore();
      const changed = applyInteractionEvent(
        store,
        interactionRequested({ payload: null })
      );

      expect(changed).toBe(false);
      expect(store.size).toBe(0);
    });

    it('rejects an interaction with an unknown status instead of storing it', () => {
      const store = createWidgetStore();
      const changed = applyInteractionEvent(
        store,
        interactionRequested({
          interaction: {
            interaction_id: 'int-1',
            revision: 1,
            status: 'bogus-status' as unknown as 'pending',
            request: {
              key: 'choice',
              prompt: 'Pick one',
              answer_schema: {},
              timeout_seconds: null,
            },
            expires_at: null,
            answer: null,
          },
        })
      );

      expect(changed).toBe(false);
      expect(store.size).toBe(0);
    });

    it('rejects an interaction missing a numeric revision instead of storing it', () => {
      const store = createWidgetStore();
      const changed = applyInteractionEvent(
        store,
        interactionRequested({
          interaction: {
            interaction_id: 'int-1',
            revision: undefined as unknown as number,
            status: 'pending',
            request: {
              key: 'choice',
              prompt: 'Pick one',
              answer_schema: {},
              timeout_seconds: null,
            },
            expires_at: null,
            answer: null,
          },
        })
      );

      expect(changed).toBe(false);
      expect(store.size).toBe(0);
    });
  });

  describe('applySessionInteractionEvents', () => {
    it('applies a mixed batch and scopes extraction by executionId', () => {
      const store = createWidgetStore();
      const changed = applySessionInteractionEvents(store, [
        widgetUpserted({ execution_id: 'exec-1' }),
        widgetUpserted({
          execution_id: 'exec-2',
          payload: {
            type: 'widget',
            widgetId: 'w3',
            widget: 'status',
            schemaVersion: '1',
            revision: 1,
            input: {},
          },
        }),
      ]);

      expect(changed).toBe(true);
      expect(extractWidgetInstances(store)).toHaveLength(2);
      expect(extractWidgetInstances(store, 'exec-1')).toHaveLength(1);
      expect(extractWidgetInstances(store, 'exec-2')).toHaveLength(1);
    });

    it('skips null and unrecognized-type entries without throwing, keeping valid ones', () => {
      const store = createWidgetStore();
      const unknownEvent = {
        type: 'something.else',
        event_id: 'evt-x',
        execution_id: 'exec-1',
        invocation_id: 'inv-1',
        node_uid: 'node-1',
        payload: {
          type: 'widget',
          widgetId: 'w-unknown',
          widget: 'alert',
          schemaVersion: '1',
          revision: 1,
          input: {},
        },
        interaction: null,
      };

      let changed = false;
      expect(() => {
        changed = applySessionInteractionEvents(store, [
          null as never,
          unknownEvent as never,
          widgetUpserted(),
        ]);
      }).not.toThrow();

      expect(changed).toBe(true);
      const instances = extractWidgetInstances(store);
      expect(instances).toHaveLength(1);
      expect(instances[0].widgetId).toBe('w1');
    });
  });

  describe('extractWidgetInstances', () => {
    function twoTurnStore() {
      const store = createWidgetStore();
      applySessionInteractionEvents(store, [
        widgetUpserted({ execution_id: 'exec-1' }),
        widgetUpserted({
          execution_id: 'exec-2',
          payload: {
            type: 'widget',
            widgetId: 'w3',
            widget: 'status',
            schemaVersion: '1',
            revision: 1,
            input: {},
          },
        }),
      ]);
      return store;
    }

    it('returns every widget across both turns when executionId is omitted', () => {
      const store = twoTurnStore();
      expect(extractWidgetInstances(store)).toHaveLength(2);
    });

    it('scopes to exactly one turn when executionId is given', () => {
      const store = twoTurnStore();
      expect(extractWidgetInstances(store, 'exec-1')[0].widgetId).toBe('w1');
      expect(extractWidgetInstances(store, 'exec-2')[0].widgetId).toBe('w3');
    });

    it('returns [] for an explicitly empty executionId, not every widget', () => {
      // Omitted (undefined) and '' are NOT interchangeable: omitting the
      // argument means "no scoping needed"; passing '' means "scope to this
      // (unknown) execution ID," which no stored instance ever has.
      const store = twoTurnStore();
      expect(extractWidgetInstances(store, '')).toEqual([]);
    });
  });

  describe('applyWidgetInstance', () => {
    it('inserts a live snapshot into a separate store', () => {
      const liveStore = createWidgetStore();
      const sourceStore = createWidgetStore();
      applyWidgetUpserted(sourceStore, widgetUpserted());
      const snapshot = extractWidgetInstances(sourceStore)[0];

      const changed = applyWidgetInstance(liveStore, snapshot);

      expect(changed).toBe(true);
      expect(extractWidgetInstances(liveStore)).toHaveLength(1);
      expect(extractWidgetInstances(liveStore)[0].envelope.input).toEqual({
        message: 'hi',
      });
    });

    it('does not let a stale live envelope revision clobber a newer restored one', () => {
      const store = createWidgetStore();
      // Restored state already has display revision 2.
      applyWidgetUpserted(
        store,
        widgetUpserted({
          payload: {
            type: 'widget',
            widgetId: 'w1',
            widget: 'alert',
            schemaVersion: '1',
            revision: 2,
            input: { message: 'restored' },
          },
        })
      );

      // A stale live chunk snapshot still at revision 1 arrives late.
      const staleSnapshot = extractWidgetInstances(sourceStoreAtRevision1())[0];
      const changed = applyWidgetInstance(store, staleSnapshot);

      expect(changed).toBe(false);
      expect(extractWidgetInstances(store)[0].envelope.input).toEqual({
        message: 'restored',
      });
    });

    it('does not let a stale live interaction revision revert a newer restored answer', () => {
      const store = createWidgetStore();
      applyInteractionEvent(
        store,
        interactionRequested({
          interaction: {
            interaction_id: 'int-1',
            revision: 2,
            status: 'answered',
            request: {
              key: 'choice',
              prompt: 'Pick one',
              answer_schema: {},
              timeout_seconds: null,
            },
            expires_at: null,
            answer: { selected: 'A' },
          },
        })
      );

      // A stale live snapshot still shows the interaction pending at revision 1.
      const staleSourceStore = createWidgetStore();
      applyInteractionEvent(staleSourceStore, interactionRequested());
      const staleSnapshot = extractWidgetInstances(staleSourceStore)[0];

      const changed = applyWidgetInstance(store, staleSnapshot);

      expect(changed).toBe(false);
      expect(extractWidgetInstances(store)[0].interaction).toMatchObject({
        status: 'answered',
        revision: 2,
      });
    });

    it('advances only the facet that actually has a newer revision', () => {
      const store = createWidgetStore();
      // Restored: display revision 2, no interaction yet.
      applyWidgetUpserted(
        store,
        widgetUpserted({
          payload: {
            type: 'widget',
            widgetId: 'w1',
            widget: 'alert',
            schemaVersion: '1',
            revision: 2,
            input: { message: 'restored' },
          },
        })
      );

      // Live snapshot: stale display revision 1, but a fresh interaction.
      // Same widgetId as the restored entry above, so this targets the same
      // store key.
      const liveSourceStore = createWidgetStore();
      applyInteractionEvent(
        liveSourceStore,
        interactionRequested({
          payload: {
            type: 'widget',
            widgetId: 'w1',
            widget: 'multiple-choice',
            schemaVersion: '1',
            revision: 1,
            input: { title: 'Pick one' },
          },
        })
      );
      const liveSnapshot = extractWidgetInstances(liveSourceStore)[0];

      const changed = applyWidgetInstance(store, liveSnapshot);

      expect(changed).toBe(true);
      const result = extractWidgetInstances(store)[0];
      expect(result.revision).toBe(2);
      expect(result.envelope.input).toEqual({ message: 'restored' });
      expect(result.interaction).toMatchObject({
        status: 'pending',
        revision: 1,
      });
    });

    function sourceStoreAtRevision1() {
      const sourceStore = createWidgetStore();
      applyWidgetUpserted(sourceStore, widgetUpserted());
      return sourceStore;
    }
  });

  describe('extractMessageExecutionIds', () => {
    it('collects unique execution ids and skips messages without one', () => {
      const ids = extractMessageExecutionIds([
        { metadata: { execution_id: 'exec-1' } },
        { metadata: { execution_id: 'exec-1' } },
        { metadata: { execution_id: 'exec-2' } },
        { metadata: {} },
        {},
      ]);

      expect(ids.sort()).toEqual(['exec-1', 'exec-2']);
    });
  });
});
