// Helpers for the list-item tools. Pure functions with no network access, so
// the safety checks can be tested without an Amazon session.

/**
 * The items of a list as an array, or throw. alexa-remote2 reports some HTTP
 * errors as success with no items, so anything but an array must not read as
 * "the item is gone".
 */
export function itemListOf(items) {
  if (!Array.isArray(items)) throw new Error('Unexpected list items from Amazon.');
  return items;
}

/**
 * Find the list item that a change request refers to, or throw.
 *
 * The caller must give both the itemId and the item's exact text, so a wrong
 * or stale ID can't change a different item than the one intended.
 */
export function findItemToChange(items, itemId, expectedName) {
  const item = itemListOf(items).find((i) => i.itemId === itemId);
  if (!item) {
    throw new Error(`No item with itemId "${itemId}" in this list. Nothing changed.`);
  }
  if (item.itemName !== expectedName) {
    throw new Error(
      `Item ${itemId} is "${item.itemName}", not "${expectedName}". Nothing changed.`
    );
  }
  return item;
}

/** True when a list item is checked off. */
export function isComplete(item) {
  return item.itemStatus === 'COMPLETE';
}
