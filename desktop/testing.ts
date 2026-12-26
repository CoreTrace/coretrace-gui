/**
 * The item at `index`, or a test failure that says which one was missing.
 *
 * Tests often know an element is there: the second call, the first row. With
 * unchecked indexing off, TypeScript cannot know it, and a `!` would only
 * silence the question. This answers it, and a test whose expectation is wrong
 * fails on the line that made it instead of on a later `undefined`.
 */
export function at<T>(items: ArrayLike<T>, index: number): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(
      `Expected an item at index ${index}, but there are ${items.length}.`,
    );
  }
  return item;
}
