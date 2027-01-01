import { Suspense, useTransition } from "react";

import { useMutation, useQuery } from "../../../src/index.ts";
import { Item, Loading } from "./item.tsx";
import { deleteItem, itemQueries } from "./items.ts";

// #region item-list
function ItemList() {
  // #region loaded
  const { data } = useQuery(itemQueries.list());
  // #endregion loaded
  const { mutate } = useMutation(deleteItem);
  const [, startTransition] = useTransition();

  const handleDelete = (id: number) => {
    startTransition(async () => {
      await mutate({
        input: id,
        // #region optimistic
        optimistic: ({ set }) => {
          set(itemQueries.list, (old) => {
            return old.filter((item) => item.id !== id);
          });
        },
        // #endregion optimistic
      });
    });
  };

  return data.map((item) => {
    return <Item key={item.id} item={item} onDelete={handleDelete} />;
  });
}

export function Items() {
  return (
    // #region loading
    <Suspense fallback={<Loading />}>
      <ItemList />
    </Suspense>
    // #endregion loading
  );
}
// #endregion item-list
