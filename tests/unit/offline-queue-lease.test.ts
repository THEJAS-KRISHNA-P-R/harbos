import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyReplayErrorStatus,
  isValidQueuedOfflineAction,
  replayOfflineQueue,
  type QueuedOfflineAction,
} from '../../src/web/lib/offline-queue.ts';

test('isValidQueuedOfflineAction rejects offline allocate-lot entries (live fencing lease required)', () => {
  const attemptedAllocation = {
    id: 'CMD-ALLOC-1',
    type: 'allocate-lot',
    tenantId: 'TEN-MUN',
    createdAt: '2026-12-20T08:00:00.000Z',
    label: 'Offline allocate lot LOT-1',
    payload: {
      lotId: 'LOT-1',
      buyerId: 'BUY-1',
      boxesAllocated: 5,
      fencingToken: 1,
    },
  };
  assert.equal(isValidQueuedOfflineAction(attemptedAllocation), false);
});

test('classifyReplayErrorStatus classifies lease expiry and fencing errors as drop (never silent retry)', () => {
  const messages = [
    'HTTP 409 LEASE_EXPIRED: Auction floor lease has expired; re-acquire lease before allocating.',
    'STALE_FENCING_TOKEN: Another auctioneer device holds this floor.',
    'MISSING_FENCING_TOKEN: fencingToken is required.',
    'Floor lease expired while offline.',
  ];
  for (const msg of messages) {
    assert.equal(classifyReplayErrorStatus(msg), 'drop', `Expected drop for: ${msg}`);
  }
});

test('replayOfflineQueue surfaces lease expiry rejection in droppedActions with original message', async () => {
  const queuedWeigh: QueuedOfflineAction = {
    id: 'CMD-WEIGH-LEASE',
    type: 'submit-weighing',
    tenantId: 'TEN-MUN',
    createdAt: '2026-12-20T08:05:00.000Z',
    label: 'Weigh lot awaiting sync',
    payload: {
      commandId: 'CMD-WEIGH-LEASE',
      vesselId: 'VSL-01',
      speciesId: 'SPC-01',
      totalBoxes: 4,
      netGrams: '80000',
    },
  };

  const rejectionMsg = 'LEASE_EXPIRED: Re-acquire floor lease before submitting.';
  const summary = await replayOfflineQueue({
    queue: [queuedWeigh],
    tenantId: 'TEN-MUN',
    executeAction: async () => ({
      status: classifyReplayErrorStatus(rejectionMsg),
      errorMessage: rejectionMsg,
    }),
  });

  assert.equal(summary.replayedActions.length, 0);
  assert.equal(summary.retriedActions.length, 0);
  assert.equal(summary.remainingQueue.length, 0);
  assert.equal(summary.droppedActions.length, 1);
  assert.equal(summary.droppedActions[0]?.action.id, 'CMD-WEIGH-LEASE');
  assert.equal(summary.droppedActions[0]?.errorMessage, rejectionMsg);
});
