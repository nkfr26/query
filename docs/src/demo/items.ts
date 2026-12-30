import { createQueryClient, defineMutation, defineQueries } from "../../../src/index.ts";

export interface Item {
  id: number;
  name: string;
}

const initialItems: Item[] = [
  { id: 1, name: "Learn React" },
  { id: 2, name: "Build an app" },
  { id: 3, name: "Deploy to production" },
];

export const rejectedId = 3;

let serverItems = initialItems;

async function wait() {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(resolve, 1000);

  await promise;
}

export const itemQueries = defineQueries("items", {
  list: async () => {
    await wait();

    return serverItems;
  },
});

export const deleteItem = defineMutation(async (id: number) => {
  await wait();

  if (id === rejectedId) {
    throw new Error("Cannot delete. Permission denied.");
  }

  serverItems = serverItems.filter((item) => {
    return item.id !== id;
  });
});

export const client = createQueryClient();

client.set(itemQueries.list(), initialItems);

export function restart() {
  serverItems = initialItems;
  client.clear();
}
