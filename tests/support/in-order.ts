export async function inOrder<T>(
  items: Iterator<T>,
  run: (item: T) => Promise<void>
): Promise<void> {
  const next = items.next();

  if (next.done === true) {
    return;
  }

  await run(next.value);
  await inOrder(items, run);
}
