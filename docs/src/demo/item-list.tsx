import { Suspense, useTransition } from "react";

import { useMutation, useQuery } from "../../../src/index.ts";
import { Item, Loading } from "./item.tsx";
import { deleteItem, itemQueries } from "./items.ts";

// #region item-list
function ItemList() {
  const { data } = useQuery(itemQueries.list());
  const { mutate } = useMutation(deleteItem);
  const [, startTransition] = useTransition();

  const handleDelete = (id: number) => {
    startTransition(async () => {
      await mutate({
        input: id,
        optimistic: ({ set }) => {
          set(itemQueries.list, (items) => {
            return items.filter((item) => {
              return item.id !== id;
            });
          });
        },
      });
    });
  };

  return data.map((item) => {
    return <Item key={item.id} item={item} onDelete={handleDelete} />;
  });
}

export function Items() {
  return (
    <Suspense fallback={<Loading />}>
      <ItemList />
    </Suspense>
  );
}
// #endregion item-list
