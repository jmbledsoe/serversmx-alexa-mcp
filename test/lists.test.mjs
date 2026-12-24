// Offline checks for checking off and deleting list items. Run: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import { AlexaClient } from '../src/alexa-client.js';

/** A client whose Amazon list is the given array; `calls` records the writes. */
function withList(items, overrides = {}) {
  const c = new AlexaClient({ authStore: null });
  const calls = [];
  c.initialized = true;
  c.confirmDelayMs = 1;
  Object.assign(c.alexa, {
    getListItemsV2: (listId, cb) => cb(null, structuredClone(items)),
    updateListItem: (listId, itemId, options, cb) => {
      calls.push(['update', listId, itemId, options]);
      items.find((i) => i.itemId === itemId).itemStatus = 'COMPLETE';
      cb(null, undefined);
    },
    deleteListItem: (listId, itemId, options, cb) => {
      calls.push(['delete', listId, itemId, options]);
      items.splice(items.findIndex((i) => i.itemId === itemId), 1);
      cb(null, { success: true });
    },
  }, overrides);
  return { c, calls };
}
const milk = () => ({ itemId: 'I1', itemName: 'milk', itemStatus: 'ACTIVE', version: 3 });

test('check off sends the current version and is confirmed by a fresh read', async () => {
  const { c, calls } = withList([milk()]);
  await c.completeListItem('L', 'I1', 'milk');
  assert.deepEqual(calls, [['update', 'L', 'I1', { version: 3, value: 'milk', completed: true }]]);
});

test('checking off a completed item writes nothing', async () => {
  const { c, calls } = withList([{ ...milk(), itemStatus: 'COMPLETE' }]);
  await c.completeListItem('L', 'I1', 'milk');
  assert.deepEqual(calls, []);
});

test('delete sends the current version and is confirmed by a fresh read', async () => {
  const { c, calls } = withList([milk()]);
  await c.deleteListItem('L', 'I1', 'milk');
  assert.deepEqual(calls, [['delete', 'L', 'I1', { version: 3 }]]);
});

test('a write that Amazon accepts but does not apply is an error', async () => {
  const ignored = (l, i, o, cb) => cb(null, { message: 'Forbidden' });
  const { c } = withList([milk()], { updateListItem: ignored, deleteListItem: ignored });
  await assert.rejects(c.completeListItem('L', 'I1', 'milk'), /does not show as checked off/);
  await assert.rejects(c.deleteListItem('L', 'I1', 'milk'), /not confirmed as gone/);
});

test('an unreadable list after a delete does not count as deleted', async () => {
  let reads = 0;
  const { c } = withList([milk()], {
    // alexa-remote2 turns an error body into success with no items
    getListItemsV2: (listId, cb) => cb(null, reads++ ? undefined : [milk()]),
  });
  await assert.rejects(c.deleteListItem('L', 'I1', 'milk'), /not confirmed as gone/);
});

test('a wrong ID or name changes nothing', async () => {
  const { c, calls } = withList([milk()]);
  for (const method of ['completeListItem', 'deleteListItem']) {
    await assert.rejects(c[method]('L', 'I9', 'milk'), /Nothing changed/);
    await assert.rejects(c[method]('L', 'I1', 'eggs'), /Nothing changed/);
  }
  assert.deepEqual(calls, []);
});

test('the real library\'s missing-version error is readable', async () => {
  const { c } = withList([{ ...milk(), version: undefined }]);
  delete c.alexa.updateListItem; // back to the prototype's method, which checks first
  await assert.rejects(c.completeListItem('L', 'I1', 'milk'), /current version/);
});
