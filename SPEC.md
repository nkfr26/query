# データ取得ライブラリ @nkfr26/query の設計

@nkfr26/query は React 19 向けのデータ取得ライブラリで、サーバーから取得したデータをキャッシュし、変更の後に取得し直す。この文書の前半「API の例」で使い方を示し、後半「設計判断」で規則とその理由を書く。

設計の方針は次のとおり。

- キャッシュは TanStack Query と同じく正規化しない。レスポンスをエントリごとに丸ごと持つ
- API は [fate] と同じく Async React に特化する
- キーは [Solid Router の `query`] と同じく、名前と引数から自動で作る。キーは表に出さず、定義そのものでキャッシュを指す
- [Query Factories] をライブラリの機能として取り入れる
- ミューテーションの戻り値の型は Zod の `SafeParseResult` と同じ形にする
- RSC を使わないストリーミング SSR に対応する
- 機能は今必要なものだけにする。持たない機能は、後から足しても今の書き方が壊れない形にしておく。設計判断では、持たない機能ごとに、それがないと書けない場面と今の書き方を書く
- 使わない機能の処理はバンドルに入れない (バンドルに入る処理の節)
- React Compiler を使うアプリでも使わないアプリでも、同じに動く。ライブラリは Compiler で事前にコンパイルせずに配る (React Compiler の節)

設計判断では、TanStack Query (main と query-v6)、fate、Solid Router と比べて、同じにした点と変えた点を書く。

## API の例

例の題材は TanStack Query のドキュメントや TkDodo のブログと同じ todos にする。無限スクロールの例は TanStack の [Infinite Queries] のガイドと同じ projects にする。`input` のないミューテーションの例は、完了した todo をまとめて消す、[TodoMVC の仕様]の「Clear completed」にする。1件を消すミューテーションの例は[TodoMVC の仕様の Item]にある各行の「remove button」にする。名前、値、表示する文言も出典に合わせる。コメントはコードとその節の本文から分からないことにだけ付ける。出典の例に同じ内容のコメントがあれば、その文言を使う。

例の画面は2つある。一覧の画面 `TodoListPage` は TodoMVC と同じく、追加のフォームと一覧を並べ、各行に完了の切り替えを置く。一覧は `"all"` か `"done"` で絞り込む ([TkDodo #8])。詳細の画面は `TodoPage` にする。一覧の画面は絞り込みを、詳細の画面は `todoId` を、ルートから props で受け取る。

### クライアントの準備

ミューテーションのエラーの型と変換関数はアプリ側で定義する。`toError` が値を返すと `MutationResult.error` に入り、throw すると Error Boundary に届く。

```ts
import { isHTTPError } from "ky";
import * as v from "valibot";

export type AppError =
  | { kind: "conflict"; message: string }
  | { kind: "validation"; message: string; fields: Partial<Record<string, [string, ...string[]]>> }
  | { kind: "unexpected"; message: string; cause: unknown };

function getProblem(error: unknown) {
  const parsed = isHTTPError(error) ? v.safeParse(ProblemSchema, error.data) : undefined;

  return parsed?.success === true ? parsed.output : undefined;
}

export function getErrorMessage(error: unknown, fallback: string): string {
  const problem = getProblem(error);

  return problem?.detail ?? problem?.title ?? fallback;
}

export function toAppError(error: unknown): AppError {
  if (isHTTPError(error)) {
    switch (error.response.status) {
      case 401: {
        throw error;
      }

      case 409: {
        return { kind: "conflict", message: getErrorMessage(error, "already in use") };
      }

      case 422: {
        return {
          kind: "validation",
          message: getErrorMessage(error, "invalid input"),
          fields: toFieldErrorsFromProblem(getProblem(error)?.errors),
        };
      }

      default: {
        break;
      }
    }
  }

  return {
    kind: "unexpected",
    message: getErrorMessage(error, "an unknown error occurred"),
    cause: error,
  };
}
```

`Register` に `mutationError` の型を登録すると、`createQueryClient` の `mutations.toError` が必須になる。

```ts
import { createQueryClient } from "@nkfr26/query";
import ky from "ky";

export const api = ky.create({ prefix: "/api" });

declare module "@nkfr26/query" {
  interface Register {
    mutationError: AppError;
  }
}

export function makeQueryClient() {
  return createQueryClient({
    queries: {
      // with SSR, we usually want to set some default staleTime
      // above 0 to avoid refetching immediately on the client
      staleTime: 60 * 1000,
      onError: (error, { hasData }) => {
        // only show error toasts if we already have data in the cache
        // which indicates a failed background update
        if (hasData) {
          toast.error(getErrorMessage(error, "Something went wrong"));
        }
      },
    },
    mutations: { toError: toAppError },
  });
}
```

`staleTime` のコメントは TanStack の [Advanced Server Rendering] のガイドから引用した。`onError` のコメントは [TkDodo #11] から引用した。

上の例では、登録した `AppError` が `MutationError` になる。ミューテーションが返す `MutationResult` は、`MutationError` を既定のエラーの型にする。

```ts
export type MutationResult<T, E = MutationError> =
  | { success: true; data: T; error?: never }
  | { success: false; error: E; data?: never };
```

`QueryProvider` にはクライアントを渡す。コンポーネントは `useQueryClient()` でクライアントを受け取る。サーバーではリクエストごとに作り、ブラウザではエントリポイントで1つ作って使い続ける (SSR の例)。

```tsx
const client = makeQueryClient();

<QueryProvider client={client}>
  <App />
</QueryProvider>;
```

### クエリの定義

クエリの `fn` は `input` を1つと、ライブラリが渡す `context` を受け取る。`context` には `signal` と `client` が入り、無限スクロールのクエリでは `pageParam` も入る。定義 (`todoQueries.detail`) に `input` を与えたもの (`todoQueries.detail(1)`) が、キャッシュの1件を指すエントリになる。オプションがなければ、`fn` を `{ fn }` で包まずに書ける。無限スクロールのクエリは定義を `infinite` で包む。

```ts
import { defineQueries, infinite } from "@nkfr26/query";

export const todoQueries = defineQueries("todos", {
  list: async (filters: string, { signal, client }) => {
    const todos = await api.get("todos", { searchParams: { filters }, signal }).json<Todo[]>();

    for (const todo of todos) {
      client.set(todoQueries.detail(todo.id), todo);
    }

    return todos;
  },
  detail: {
    fn: async (id: number, { signal }) => {
      return await api.get(`todos/${id}`, { signal }).json<Todo>();
    },
    staleTime: 5000,
  },
});

export const labelQueries = defineQueries("labels", {
  list: {
    fn: async (_, { signal }) => {
      return await api.get("labels", { signal }).json<Label[]>();
    },
    // rarely changes, so the automatic invalidation after mutations skips it
    staleTime: Infinity,
  },
});

export const projectQueries = defineQueries("projects", {
  // an infinite query is one entry that is fetched page by page
  list: infinite({
    fn: async (_, { signal, pageParam }) => {
      return await api
        .get("projects", { searchParams: { cursor: pageParam }, signal })
        .json<ProjectPage>();
    },
    initialPageParam: 0,
    getNextPageParam: ({ lastPage }) => {
      return lastPage.nextCursor;
    },
  }),
});
```

### ミューテーションの定義

ミューテーションは1つずつ定義する。ミューテーションが成功すると、ライブラリは既定ですべてのエントリを invalidate する。`invalidates` を書くと、範囲を狭められる。サーバーのデータを変えない処理では、`[]` を渡して何も invalidate しない。`updates` の `set` はレスポンスをエントリに書き、`remove` はサーバーで消したデータのエントリを消す。どちらのエントリも invalidate しない。`remove` は表示中のエントリを表示しなくなるまで残す。ミューテーションは invalidate で始まった再取得を待ってから終わる。待つ再取得は `awaits` で選べる。クエリと同じく、オプションがなければ `fn` だけを渡せる。

```ts
import { defineMutation } from "@nkfr26/query";

export const addTodo = defineMutation(async (newTodo: { title: string }) => {
  return await api.post("todos", { json: newTodo }).json<Todo>();
});

export const updateTodo = defineMutation({
  fn: async (newTodo: Todo) => {
    return await api.put(`todos/${newTodo.id}`, { json: newTodo }).json<Todo>();
  },
  updates: ({ data, set }) => {
    set(todoQueries.detail(data.id), data);
  },
  invalidates: [todoQueries.list],
});

export const removeTodo = defineMutation({
  fn: async (id: number) => {
    await api.delete(`todos/${id}`);
  },
  updates: ({ input, remove }) => {
    remove(todoQueries.detail(input));
  },
});

export const clearCompletedTodos = defineMutation(async () => {
  await api.delete("todos", { searchParams: { done: true } });
});
```

`input` のないミューテーションは呼び出しのオブジェクトを省略できる。

```ts
const { mutate: clearCompleted } = useMutation(clearCompletedTodos);

await clearCompleted();

await clearCompleted({
  optimistic: ({ set }) => {
    set(todoQueries.list, (old) => {
      return old.filter((todo) => {
        return !todo.done;
      });
    });
  },
});
```

`invalidates` は配列でも、`input` とレスポンス (`data`) から決める関数でも書ける。

```ts
invalidates: ({ input }) => {
  return [todoQueries.detail(input.id), todoQueries.list];
},
```

`awaits` に書いた範囲の外の再取得は待たずに続く。例: 無限スクロールの一覧 (`projectQueries.list`) を表示している画面でも、todo の再取得だけを待つ。

```ts
awaits: [todoQueries],
```

ミューテーションごとにエラーの扱いを変えるときは、定義に `toError` を書く。そのミューテーションでは `createQueryClient` の `mutations.toError` の代わりに、定義の `toError` を使う。定義の `toError` の戻り値の型が、そのミューテーションの `MutationResult.error` の型になる。

```ts
toError: (error) => {
  if (isHTTPError(error) && error.response.status === 404) {
    return {
      kind: "deleted",
      message: getErrorMessage(error, "this todo was deleted"),
    };
  }

  return toAppError(error);
},
```

### クライアントのメソッド

クライアントのメソッドはキャッシュを名前空間 (`todoQueries`)、定義 (`todoQueries.detail`)、エントリ (`todoQueries.detail(1)`) のどれかで指す。この3つの階層をまとめてスコープと呼ぶ。スコープは配下のエントリすべてに一致する。受け取れる階層はメソッドごとに違う。`invalidate` はどの階層でも、`get` と `set` は定義かエントリ、`query` と `remove` はエントリだけを受け取る。`remove` はサーバーで消したデータのエントリを消す。定義を渡した `invalidate` は`predicate` で `input` の値から対象を選べる。例では、[TkDodo #8] と同じく、今の一覧のほかをすべて invalidate する。

```ts
// returns cached data if fresh, otherwise fetches
await client.query(todoQueries.detail(1));

// prefetch. swallow errors here, because usually they will fetch again in `useQuery`
client.query(todoQueries.detail(1)).catch(noop);

// uses cached data even if it is old
await client.query({ ...todoQueries.detail(1), staleTime: Infinity });

// one method covers `getQueryData` and `getQueriesData` in TanStack Query
// an entry gives `Todo | undefined`, and a definition gives `[entry, Todo][]`
client.get(todoQueries.detail(1));

client.get(todoQueries.detail);

// one method covers `setQueryData` and `setQueriesData` in TanStack Query
client.set(todoQueries.detail(1), todo);

client.set(todoQueries.list, (old) => {
  return old.filter((item) => {
    return item.id !== deletedId;
  });
});

// invalidate every query in the cache
// the promise resolves once the refetch settles, and never rejects
await client.invalidate();

await client.invalidate(todoQueries);

await client.invalidate(todoQueries.list);

await client.invalidate(todoQueries.detail(1));

await client.invalidate(todoQueries.list, {
  predicate: ({ input }) => {
    return input !== filters;
  },
});

const result = await client.mutate(addTodo, { input: { title: "Do Laundry" } });

await client.mutate(clearCompletedTodos);

client.remove(todoQueries.detail(1));

client.clear();
```

prefetch のコメントは TanStack の [Prefetching & Router Integration] のガイドから引用した。引数のない `invalidate` のコメントは [Query Invalidation] のガイドから引用した。

### データを読む

`useQuery` は Suspense 前提で、データがない間は suspend する。描画された時点で `data` は必ずある。取得中かどうかは別のフック `useIsFetching` で読む。`useIsFetching` はスコープを渡すとその範囲のエントリのどれかが取得中かどうかを、引数を省くとキャッシュ全体で取得中のエントリがあるかどうかを `boolean` で返す。

```tsx
function TodoPage({ todoId }: { todoId: number }) {
  const detail = todoQueries.detail(todoId);
  const { data: todo } = useQuery(detail);
  const isFetching = useIsFetching(detail);

  return (
    <article>
      {isFetching && <div>Refreshing...</div>}
      <h1>{todo.title}</h1>
    </article>
  );
}
```

`useQueries` は、複数のエントリを並行して取得する。`useQuery` と同じ結果を、エントリの順に並べた配列で返す。

```tsx
const [{ data: todo }, { data: labels }] = useQueries([
  todoQueries.detail(todoId),
  labelQueries.list(),
]);
```

画面ごとのオプションは TanStack の `queryOptions` と同じく、エントリをスプレッドして書く。例: フォームの編集中は `staleTime: Infinity` にして再取得しない。

```tsx
function EditTodoPage({ todoId }: { todoId: number }) {
  const { data: todo } = useQuery({ ...todoQueries.detail(todoId), staleTime: Infinity });

  return (
    <form>
      <input name="title" defaultValue={todo.title} />
    </form>
  );
}
```

無限スクロールのクエリも `useQuery` で読む。次のページは transition の中で読み、読む間も今のページを表示し続ける。

```tsx
function Projects() {
  const { data, fetchNextPage, hasNextPage } = useQuery(projectQueries.list());
  const [isPending, startTransition] = useTransition();

  return (
    <>
      {data.pages.flatMap((group) => {
        return group.data.map((project) => {
          return <p key={project.id}>{project.name}</p>;
        });
      })}
      <button
        type="button"
        onClick={() => {
          startTransition(async () => {
            await fetchNextPage();
          });
        }}
        disabled={!hasNextPage || isPending}
      >
        {(() => {
          if (isPending) {
            return "Loading more...";
          }

          if (hasNextPage) {
            return "Load More";
          }

          return "Nothing more to load";
        })()}
      </button>
    </>
  );
}
```

### データを書く

連続して操作できるようにしたい場面では、`mutate` を `useTransition` の `startTransition` の中で呼ぶ。`optimistic` の `set` に定義を渡すと、表示中のその定義のエントリすべてに updater を当てる。updater の第2引数の `input` で、エントリごとに書き換えを変えられる。

```tsx
function ToggleTodoButton({ todo }: { todo: Todo }) {
  const { mutate: update } = useMutation(updateTodo);
  const [, startTransition] = useTransition();

  return (
    <button
      type="button"
      onClick={() => {
        startTransition(async () => {
          const newTodo = { ...todo, done: !todo.done };

          const result = await update({
            input: newTodo,
            optimistic: ({ set }) => {
              set(todoQueries.list, (old, { input: filters }) => {
                return old.flatMap((item) => {
                  const next = item.id === newTodo.id ? newTodo : item;

                  return filters !== "done" || next.done ? [next] : [];
                });
              });
            },
          });

          if (!result.success) {
            toast.error(result.error.message);
          }
        });
      }}
      disabled={todo.id === -1}
    >
      {todo.done ? "Mark as open" : "Mark as done"}
    </button>
  );
}
```

1回ずつ確定させればよい場面では、`useMutation` が返す `action` を `useActionState` に渡す。`isPending` は再取得が終わるまで続くので、一覧が新しいデータになるのと同時に、ボタンを押せるようになる。

```tsx
const NewTodoSchema = v.object({ title: v.string() });

function AddTodoForm() {
  const { action } = useMutation(addTodo);
  const [result, add, isPending] = useActionState(action, null);

  return (
    <form
      action={(formData) => {
        const { title } = v.parse(NewTodoSchema, Object.fromEntries(formData));
        add({
          input: { title },
          optimistic: ({ set }) => {
            set(todoQueries.list("all"), (old) => {
              return [...old, { id: -1, title, done: false }];
            });
          },
        });
      }}
    >
      <input name="title" />
      <button type="submit" disabled={isPending}>
        {isPending ? "Adding todo..." : "Add Todo"}
      </button>
      {result?.error && <p role="alert">{result.error.message}</p>}
    </form>
  );
}
```

押した場所と別の場所で未確定の値を示すには、`useQuery` が返す `confirmed` と比べる。`confirmed` には、楽観的な値を当てる前のデータが入る。

```tsx
function TodoList({ filters }: { filters: string }) {
  const { data: todos, confirmed } = useQuery(todoQueries.list(filters));
  const confirmedTodos = new Set(confirmed);

  return (
    <ul>
      {todos.map((todo) => {
        return (
          <li key={todo.id} style={{ opacity: confirmedTodos.has(todo) ? 1 : 0.5 }}>
            {todo.title}
            <ToggleTodoButton todo={todo} />
          </li>
        );
      })}
    </ul>
  );
}
```

フォームライブラリ (Formisch など) の送信処理では、`mutate` を直接呼び、返る `MutationResult` を `await` で待つ。

```tsx
const form = useForm({ schema: NewTodoSchema });
const { mutate: add } = useMutation(addTodo);
const navigate = useNavigate();

return (
  <Form
    of={form}
    onSubmit={async (values) => {
      const result = await add({ input: values });

      if (result.success) {
        navigate({ to: "/todos/$todoId", params: { todoId: String(result.data.id) } });
      } else if (result.error.kind === "validation") {
        setErrors(form, { path: ["title"], errors: result.error.fields["title"] ?? null });
      }
    }}
  >
    ...
  </Form>
);
```

### エラーを扱う

データのないエントリの取得が失敗すると、エラーは Error Boundary に届く。リトライでは `onReset` で invalidate する。invalidate されたエントリは、次に表示するときに再取得する。

```tsx
import { ErrorBoundary } from "react-error-boundary";
import type { FallbackProps } from "react-error-boundary";

function TodoListError({ resetErrorBoundary }: FallbackProps) {
  return (
    <div>
      There was an error!
      <button type="button" onClick={resetErrorBoundary}>
        Try again
      </button>
    </div>
  );
}

function TodoListPage({ filters }: { filters: string }) {
  const client = useQueryClient();

  return (
    <>
      <AddTodoForm />
      <ErrorBoundary
        onReset={() => {
          void client.invalidate();
        }}
        FallbackComponent={TodoListError}
      >
        <Suspense fallback={<p>Loading...</p>}>
          <TodoList filters={filters} />
        </Suspense>
      </ErrorBoundary>
    </>
  );
}
```

### テスト

[TkDodo #5] の例と同じく、ネットワークを msw でモックし、テストごとにクライアントを作る。再試行は通信層の ky が行うので、セットアップで ky の再試行を切る。Testing Library の `render` を同期で呼ぶと、`use()` で suspend した部品は fallback のまま描画し直されない。そのため、[TkDodo #5] と違い、`render` を `await act(...)` で包む。

```ts
// vitest.setup.ts
vi.mock(import("./src/api"), async (importOriginal) => {
  const mod = await importOriginal();

  return { ...mod, api: mod.api.extend({ retry: 0 }) };
});

export const server = setupServer(
  http.get("*/todos", () => {
    return HttpResponse.json([{ id: 1, title: "Do Laundry", done: false }]);
  })
);

beforeAll(() => {
  server.listen();
});

afterEach(() => {
  server.resetHandlers();
});

afterAll(() => {
  server.close();
});
```

```tsx
async function renderWithClient(ui: ReactElement) {
  const client = makeQueryClient();

  return await act(() => {
    return render(<QueryProvider client={client}>{ui}</QueryProvider>);
  });
}

describe("query component", () => {
  it("successful query component", async () => {
    await renderWithClient(<TodoListPage filters="all" />);
    await expect(screen.findByText(/do laundry/iu)).resolves.toBeInTheDocument();
  });

  it("failure query component", async () => {
    server.use(
      http.get("*", () => {
        return HttpResponse.error();
      })
    );
    await renderWithClient(<TodoListPage filters="all" />);
    await expect(screen.findByText(/there was an error/iu)).resolves.toBeInTheDocument();
  });
});
```

### SSR

サーバーの `fn` が API を呼ぶときも、ブラウザと同じく、ページの URL を相対 URL の基準にし、ユーザーの Cookie を送る。どちらもページのリクエストから分かるので、`api` (クライアントの準備) はサーバーではページのリクエストを読む。読む関数はサーバーのエントリポイントが渡すので、`api` とクエリの定義はサーバーとブラウザで同じものを使う。

```ts
// api.ts
import ky from "ky";

let getRequest: (() => Request | undefined) | undefined;

export function readRequestWith(read: () => Request | undefined) {
  getRequest = read;
}

export const api = ky.create({
  prefix: "/api",
  hooks: {
    init: [
      (options) => {
        const request = getRequest?.();

        if (request !== undefined) {
          options.baseUrl = request.url;
        }
      },
    ],
    beforeRequest: [
      ({ request }) => {
        const cookie = getRequest?.()?.headers.get("cookie") ?? "";

        if (cookie !== "") {
          request.headers.set("cookie", cookie);
        }
      },
    ],
  },
});
```

サーバーのエントリポイントでは受け取ったリクエストを [AsyncLocalStorage] に入れ、`run` に渡した関数の中で描画する。リクエストごとにクライアントを作り、React が描画した HTML のストリームを `injectQueryData` に通す。`injectQueryData` はサーバーで取得したデータを HTML に差し込む。

```tsx
// server.tsx
import { AsyncLocalStorage } from "node:async_hooks";

import { QueryProvider, injectQueryData } from "@nkfr26/query";
import { renderToReadableStream } from "react-dom/server";

const asyncLocalStorage = new AsyncLocalStorage<Request>();

readRequestWith(() => {
  return asyncLocalStorage.getStore();
});

async function handler(request: Request) {
  return await asyncLocalStorage.run(request, async () => {
    const client = makeQueryClient();

    const stream = await renderToReadableStream(
      <QueryProvider client={client}>
        <App />
      </QueryProvider>,
      { bootstrapScripts: ["/main.js"] }
    );

    return new Response(stream.pipeThrough(injectQueryData(client)), {
      headers: { "content-type": "text/html" },
    });
  });
}
```

ブラウザのエントリポイントでは `hydrateRoot` の前に `receiveQueryData` を呼ぶ。届いたデータはクライアントのキャッシュに入る。

```tsx
// main.tsx
import { QueryProvider, receiveQueryData } from "@nkfr26/query";
import { hydrateRoot } from "react-dom/client";

const client = makeQueryClient();

receiveQueryData(client);

hydrateRoot(
  document,
  <QueryProvider client={client}>
    <App />
  </QueryProvider>
);
```

`handler` と `hydrateRoot` の呼び出しは、React の [renderToReadableStream] と [hydrateRoot] のドキュメントの例を、2つのフックは ky の [hooks.init] と [hooks.beforeRequest] の例を元にした。React Router では `entry.server` と `entry.client` に、TanStack Start では `src/server.ts` と `src/client.tsx` に、同じものを書く。Start は処理中のリクエストを返す `getRequest()` を持つので、`asyncLocalStorage` を作らずに `readRequestWith(getRequest)` と書く。

## 設計判断

### 実装の前提

[TanStack Query v6][TanStack v6 のロードマップ] と同じく、次のことを前提にする。

- React 19 以上を対象にする。Async React に特化するので、React 19 の Actions、`useActionState`、`useOptimistic` を前提にする
- Suspense との連携には `use()` を使う。React は `throw promise` を非推奨にしている
  - データがすでにある描画でも毎回 `use()` を呼び、取得で得たデータにはその取得の promise (`status: "fulfilled"`) を渡す。React DevTools や Performance Tracks が suspend から描画完了まで同じ promise を追跡できるようにするため ([How to implement a promise cache])
  - 開発中 (`process.env.NODE_ENV !== "production"`) は、取得の promise にクエリのキーを `displayName` として付ける。本番では付けない
- ESM のみで配布する。CJS や古いバンドラ向けのビルドは出さない
- 対象ブラウザは Chrome 119、Firefox 121、Edge 119、Safari 17.4、iOS 17.4 以上にする。`Promise.withResolvers` などを使える
- キャッシュの変更は microtask でまとめて届ける

### スコープ

キーという概念は表に出さず、`defineQueries` が作る定義そのものでキャッシュを指す。キャッシュを指すものをスコープと呼び、スコープには3つの階層がある。

| 階層 | 例 | 指す範囲 | API での名前 |
| --- | --- | --- | --- |
| 名前空間 | `todoQueries` | todos のすべて | `namespace` (`describeScope` の戻り値) |
| 定義 | `todoQueries.detail` | detail のすべての `input` | `definition` (`describeScope` の戻り値) |
| エントリ | `todoQueries.detail(1)` | 1件 | `entry` (型は `QueryEntry`) |

エントリを作っても取得はしない。

ドキュメントでは木構造のたとえで説明する。用語はデータ構造で標準的な根、葉、部分木を使う。API の名前は `scope` や `entry` のようなキャッシュの言葉で揃え、たとえの言葉は API に出さない。

```
todoQueries                       ← 根 (名前空間)
├── list                          ← 子 (定義)
│   ├── list("all")               ← 葉 (エントリ)
│   └── list("done")              ← 葉 (エントリ)
└── detail                        ← 子 (定義)
    ├── detail(1)                 ← 葉 (エントリ)
    └── detail(2)                 ← 葉 (エントリ)
```

> スコープは木の中の1つのノードを指し、そのノードを根とする部分木のすべての葉に一致する。

- 公開 API は文字列のキー (Solid Router の `keyFor`) ではなく定義を受け取る。定義なら型が付くため。打ち間違いは型エラーになり、定義の名前はエディタの名前の変更でまとめて変えられる
  - 文字列はネットワーク越しに送れるが、定義は送れない。送る場面にはサーバーからの再取得の指示や WebSocket がある
- API の中の名前は指せる階層で使い分ける
  - どの階層でも受け取る場所は `scope` と呼び、型は `QueryScope` にする。`scope` は「範囲」という意味なので、配下を含むことが名前から読める
  - エントリだけを受け取る場所は `entry` と呼び、型は `QueryEntry` にする。例: `useQuery(entry)`、`client.query(entry)`、`client.remove(entry)`、`queries.onError` の `{ entry }`、定義を渡した `get` が返す `[entry, T][]`
  - 定義だけを受け取る場所は `definition` と呼び、型は `QueryDefinition` にする。例: 定義を渡した `get` と `set`、`predicate` を付けた `invalidate`
  - 無限スクロールのクエリの定義とエントリの型は、`InfiniteQueryDefinition` と `InfiniteQueryEntry` にする。`useQuery` が `fetchNextPage` と `hasNextPage` を返すかどうかを、型で決めるため
  - この `scope` は TanStack のミューテーションの `scope` とは関係がない。TanStack の `scope` は同じ id のミューテーションを順番に実行する列を指す
- `QueryScope` を受け取る API は第1引数に `scope` を取り、`scope` の配下のエントリすべてに一致する
  - 表示中かどうかでエントリを選ぶ手段は持たない。TanStack では、クエリのフィルタの `type` がこれに当たる。TanStack のドキュメントにある `type` の用途のうち、表示中のものを再取得する用途は invalidate で書ける。表示していないものを消す用途は、`remove` がエントリだけを受け取るので起きない
  - TanStack の `exact` は持たない。データを持つのは葉のエントリだけで、エントリは `input` 全体で比べる。そのため、範囲を指すスコープと1件を指すスコープが重ならない。名前空間や定義に `exact` を付けても何にも一致せず、エントリに付けても結果は変わらない
    - TanStack で `exact` が要るのは、アプリが書くキーを前方一致で比べるため。`['todos']` のように、範囲でもありデータでもあるキーがある。オブジェクトは部分一致で比べ、`{ type: 'done' }` は `{ type: 'done', page: 2 }` に一致する
- 受け取れる階層は API ごとに決める
  - `client.invalidate`、`useIsFetching`、`defineMutation` の `invalidates` は、すべての階層を受け取る。`client.invalidate` と `useIsFetching` は、引数がなければすべてのエントリを対象にする
  - `client.get` と `client.set` は定義とエントリだけを受け取る。名前空間は配下のデータ型がばらばらで、型を付けられないため。`updates` と `optimistic` の `set` も同じ
  - `client.query`、`useQuery`、`useQueries` は、エントリだけを受け取る。`client.remove` と `updates` の `remove` も同じ (キャッシュを消す操作の節)
- `client.invalidate` に定義を渡したときは、第2引数の `predicate` で、`input` の値から対象を選べる。TanStack の `predicate` に当たる。例: TanStack のドキュメントにある、`version` が 10 以上のものを invalidate する例は、`client.invalidate(definition, { predicate: ({ input }) => input.version >= 10 })` と書く
  - `predicate` は、各エントリの `{ input }` を受け取る。`set` の updater の第2引数と同じ形で、`input` の型は定義の `fn` から推論される。TanStack の `predicate` はクエリのオブジェクトを受け取り、キーの配列を位置で読むので、型が付かない
  - データのないエントリも選べる。例: データがないまま失敗したエントリ
  - `predicate` は名前空間には使えない。配下の定義ごとに `input` の型が違うため。エントリにも、選ぶ対象がないので使えない
  - `set` とミューテーションの `invalidates` は`predicate` を受け取らない。`set` では updater の第2引数の `input` で書き分ける。`invalidates` で選びたいときは定義ごと invalidate する。余分に取得するだけで、表示は正しい
- `client.get` と `client.set` の型は渡す階層で分ける
  - エントリを渡すと、`get` は `T | undefined` を返す。`set` は、値か updater を受け取る。型は `T | ((old: T, { input }) => T)`
  - 定義を渡すと、`get` は `[entry, T][]` を返す。`set` に渡した updater は一致した各エントリに当てる。`entry` は `todoQueries.detail(1)` のようなエントリで、そのまま `set` などに渡せる。`receiveQueryData` で受け取ったまま一度も読まれないエントリの扱いは SSR の節に書く
- `set` の updater はデータのあるエントリにだけ当てる。そのため、どこで使っても `old` の型は `T` になる
  - データのないエントリに最初のデータを入れるときは、値で渡す。例: 事前の投入、レスポンスでの書き込み
  - TanStack の `setQueryData` の updater は `TData | undefined` を受け取り、`undefined` を返すと何もしない。そのため、`prevItem ? { ... } : undefined` と毎回書く ([TkDodo #29])。前方一致の `setQueriesData` はデータのないクエリにも updater を呼ぶ。また、`setQueriesData` は型を推論できないので、型引数を手で書く。書いた型引数は確かめられない。この設計では、定義から型が決まる
- `set` の updater は第2引数で `{ input }` を受け取る。`input` は当てているエントリの `input` で、`todoQueries.list("done")` なら `"done"` になる
  - `{ input }` は、定義を渡したときに、エントリごとに書き換えを変えるために使う。例: 未完了に戻した todo を、完了済みの一覧から外す (API の例の `ToggleTodoButton`)。[TkDodo #29] の、絞り込みに合わなくなった項目を一覧から消す例と同じ
  - `client.set`、`updates` の `set`、`optimistic` の `set` で同じ形にする
  - `input` の型は、定義の `fn` が受け取る `input` の型から推論される
  - `updates` の中では、ミューテーションの `input` と名前がぶつかる。updater の側の名前を付け替える。例: `(old, { input: filters }) => ...`
  - TanStack の `setQueriesData` の updater はデータだけを受け取る。キーごとに書き換えを変えるには、`getQueriesData` で一致したクエリを回し、`setQueryData` を1件ずつ呼ぶ
- エントリは名前空間の名前、定義の名前、`input` から作る文字列で比べる
  - `input` の構造が等しければ、プロパティの順序が違っても同じエントリとみなす。比べ方は TanStack や Solid Router と同じにする。普通のオブジェクトはキーを並べ替えたうえで `JSON.stringify` した文字列で比べる
  - `JSON.stringify` と同じく、`input` の `undefined` は「ない」とみなし、`null` は値として比べる。`list()` と `list(undefined)` は同じエントリになり、`list(null)` は別のエントリになる。プロパティも同じで、`{ q: undefined }` は `{}` と同じエントリ、`{ q: null }` は別のエントリになる
  - `input` は JSON にできる値 (有限の数などのプリミティブ、配列、普通のオブジェクト) にする。ほかの値は文字列にすると崩れる。`Date` は ISO 文字列と同じエントリになる。`NaN`、`Infinity`、`-Infinity` は `null` と、`-0` は `0` と同じエントリになる。`Map` と `Set` は中身が失われて `{}` になる。`BigInt` では `JSON.stringify` が例外を投げる
  - JSON にできる値かどうかは、型では確かめない (TanStack と同じ)
  - SSR でサーバーのキャッシュがブラウザで当たるのも、この文字列が一致することが前提になる
  - アプリが比べ方を変える仕組みは持たない。TanStack v6 の `hashFn` と `equalityFn` に当たる。そのため、`Map` や `Set` を `input` に入れると、中身が違っても同じエントリになる。アプリが JSON にできる値に変えてから渡す。例: `Set` は並べた配列にし、`BigInt` は文字列にする
- 名前空間の名前はアプリの中で一意にする。同じ名前の名前空間が2つあると、定義の名前と `input` が同じエントリは、同じキャッシュを使う
  - 名前で比べるのは、サーバーとブラウザで同じ文字列を作るため (SSR の節)。定義のオブジェクトはサーバーとブラウザで別のものになるので、比べる材料にできない
- エントリは TanStack の `queryOptions` の戻り値と同じく、オプションのオブジェクトにする。画面ごとのオプションはエントリをスプレッドして書く。例: `useQuery({ ...entry, staleTime: Infinity })` ([TkDodo #31])
  - `useQuery` と `client.query` はTanStack と同じくオブジェクト1つを受け取る。定義の値と画面ごとの値のどちらを使うかは、スプレッドの順番で決まる
  - エントリはキャッシュのどこを指すかを、表に出ない symbol のキーに持つ。スプレッドしてもこのキーは消えず、データの型も残る
  - エントリのプロパティにする定義の値は、画面ごとに変えてよい `staleTime` だけにする。`fn`、`gcTime`、`initialPageParam`、`getNextPageParam` はエントリに1つしか効かないので、プロパティにしない
  - 打ち間違いや `gcTime` のように、受け付けないプロパティを書くと型エラーになる。エントリをスプレッドしていないオブジェクトも型エラーになる
- `scope` がどのクエリを指すかは、`scope` のプロパティではなく別の関数 `describeScope` で読み出す。ログ、エラー監視、devtools で使う
  - 戻り値は次のとおり
    | 呼び出し | 戻り値 |
    | --- | --- |
    | `describeScope(todoQueries)` | `{ namespace: "todos" }` |
    | `describeScope(todoQueries.detail)` | `{ namespace: "todos", definition: "detail" }` |
    | `describeScope(todoQueries.detail(1))` | `{ namespace: "todos", definition: "detail", input: 1 }` |
  - プロパティにしないのは、名前がぶつかるため。名前空間のプロパティはアプリが付けた定義の名前なので、`name` という定義があれば衝突する。定義は関数なので、`name` や `toString` をすでに持っている
- ライブラリは devtools を持たず、devtools に要るキャッシュの一覧や内部状態も公開 API に出さない。そのため、キャッシュの中身を一覧する画面は作れない
  - fate と Solid Router にもキャッシュ用の devtools はない

### 関数の引数と名前

ライブラリに渡す関数の引数は次の規則で決める。

> 必ず使う主な値を1つだけ位置で受け取る。ライブラリが渡すもの (`context` など) は、最後のオブジェクトにまとめる。主な値がない関数は、オブジェクト1つで受け取る。

使わないものは分割代入で書かなければよいので、使わない引数を並べて書く必要がない。

| 関数 | 主な値 | 形 |
| --- | --- | --- |
| クエリの `fn` | `input` | `(input, { signal, client, pageParam })` |
| ミューテーションの `fn` | `input` | `(input)` |
| `queries.onError` | `error` | `(error, { entry, hasData })` |
| `toError` | `error` | `(error)` |
| `set` の updater | `old` | `(old, { input })` |
| `updates` | なし | `({ input, data, set, remove })` |
| `invalidates` (関数で書く場合) | なし | `({ input, data })` |
| `awaits` (関数で書く場合) | なし | `({ input, data })` |
| `client.invalidate` の `predicate` | なし | `({ input })` |
| `optimistic` | なし | `({ set })` |
| 無限スクロールの `getNextPageParam` | なし | `({ lastPage, lastPageParam, allPages, allPageParams })` |

- クエリの `fn` が受け取る `input` は1つだけにする。複数の値はオブジェクトにまとめる
  - 引数を省略した場合と `undefined` を渡した場合を、特別な規則なしに同じエントリとみなせる。オブジェクトの `undefined` のプロパティは「ない」とみなす。可変長の引数だと、`["react"]` と `["react", undefined]` が別のエントリになる
  - ログや devtools で、値に名前が付いた形で読める。例: `["react", 2]` ではなく `{ q: "react", page: 2 }`
  - 型パラメータが1つで済み、タプルを扱わなくてよい
  - 値が2つ以上のときにオブジェクトで包む手間は受け入れる
- 規則の例外は `input` のないクエリだけにする。`context` を使うときは、使わない第1引数を `_` と書く。例: `(_, { signal }) => ...`。`context` も使わなければ、引数なしの関数にする
  - クエリの `fn` は、アプリが `input` の型を書く場所なので、位置で受け取る形を優先する。オブジェクト1つにすると、`input` の型を書くためにオブジェクト全体の型を書くことになる。無限スクロールのクエリでは `pageParam` の型も書く
  - `updates`、`invalidates`、`awaits`、`predicate` では、受け取る値の型が `fn` から推論される。そのため、オブジェクト1つにしても型を書く必要がない
- `getNextPageParam` が受け取る4つの値は、どれも取得済みのページの状態の一部で、方式によって組み合わせて使う。そのため、1つを主な値にできない
  | 方式                   | 使う値                        |
  | ---------------------- | ----------------------------- |
  | カーソル               | `lastPage`                    |
  | ページ番号             | `lastPage` と `lastPageParam` |
  | 総数で終わりを判断する | `lastPage` と `allPages`      |
  | ページ数が決まった一覧 | `lastPageParam`               |
  - TanStack は4つの値を `(lastPage, allPages, lastPageParam, allPageParams)` の位置で受け取る。そのため、ページ番号の方式では `(lastPage, _allPages, lastPageParam)` と書く。この設計では `({ lastPage, lastPageParam })` で済む
  - TanStack と同じつもりで `(lastPage) => lastPage.nextCursor` と書くと、`nextCursor` がないという型エラーになる
  - 名前は TanStack の引数名と同じにする。`lastPage` などの名前を付け直す場面はないので、位置で受け取る利点もない。位置で受け取る利点は `set` の updater (`(old) => ...`) のように値の意味に合った名前を付けられることだけ
- `context` を最後に置く点は TanStack と同じ。TanStack も`context` とアプリの値を両方受け取る関数では `context` を最後に置く。例: `mutationFn(variables, context)`、`onSuccess(data, variables, onMutateResult, context)`
  - TanStack の `queryFn` が `context` だけを受け取るのは、`input` に当たる引数がないため。TanStack では、値はキーとクロージャから来る
  - Solid Router の `query` は呼び出しの引数をそのまま受け取る。`context` は持たない
  - TanStack と同じつもりでクエリの `fn` を `({ signal }) => ...` と書くと、`{ signal }` が `input` になる。この場合、普通のクエリでは、エントリを作る `labelQueries.list()` で `input` が足りないという型エラーになる。無限スクロールのクエリでは、`infinite` に渡した `fn` の型が合わないという型エラーになる
    - この型エラーを出すため、ライブラリの型は、型を書かない `input` を `unknown` として受け取る。`input` が `never` や `any` になると、`({ signal }) => ...` と書いても型エラーにならず、実行時に `undefined` の分割代入で TypeError になる。`defineQueries` の型パラメータの制約に `any` を使うと、`infinite` の `input` が `any` になる
- クエリの `fn` が受け取る `context` は、TanStack の `QueryFunctionContext` と同じく `client` を含む
  - SSR ではリクエストごとにクライアントを作る。そのため、`fn` の中でキャッシュを触るときは、import したクライアントではなく `context.client` を使う
  - リクエストの情報は `context` に入れない。アプリの `api` が読む (SSR の節)
- 名前は TanStack に揃える。対象は `data`、`error`、`context`、`signal`、`client`、`pageParam`、`mutate`、`predicate`、updater の `old`。TanStack のドキュメントの例は updater で `old` か `oldData` を使う
  - `input` は TanStack の `variables` に当たるが、名前は `input` にする。この設計の値は1つで、数値や文字列のこともある。例: `describeScope` の結果は `{ input: 1 }` になる
  - `variables` は、GraphQL の名前付きの値の集まりから来た複数形なので、1つの値には合わない。tRPC と fate も `input` を使う
- アプリが自分で型を書く値には、名前の付いた型を用意する。クエリの `fn` の `context` は `QueryContext`、`set` と `optimistic` の updater は `Updater`、`useQuery` と `useQueries` の結果は `QueryResult` (無限スクロールのエントリでは `InfiniteQueryResult`) にする
  - 例: 取得の関数を `defineQueries` の外に書くときは、`async function fetchTodo(id: number, { signal }: QueryContext)` と書く。`useQuery` を包むフックの戻り値の型は `QueryResult<Todo>` と書く
  - 型の名前は TanStack の `QueryFunctionContext` と `UseQueryResult` には揃えない。この設計では関数を `fn` と呼び、`mutate` の結果の型を `MutationResult` と呼ぶので、それに合わせる

### オプションを書く場所

- オプションを書く場所は4つある
  | 場所 | 書き方 |
  | --- | --- |
  | クライアント全体 | `createQueryClient` の `queries` と `mutations` に書く |
  | 定義 | `defineQueries` の各定義と、`defineMutation` に書く |
  | 画面ごと | `useQuery({ ...entry, staleTime: Infinity })` のように、エントリをスプレッドして書く |
  | 呼び出しごと | `client.query` に渡すエントリ、`client.invalidate` の第2引数、ミューテーションの呼び出しのオブジェクトに書く |
- クライアント全体の値は、クエリの設定なら `queries` に、ミューテーションの設定なら `mutations` に書く。定義にも書ける設定は定義と同じ名前にする
  | 置き場所    | 設定                                                                           |
  | ----------- | ------------------------------------------------------------------------------ |
  | `queries`   | `staleTime`、`gcTime`、`refetchOnWindowFocus`、`refetchOnReconnect`、`onError` |
  | `mutations` | `toError`                                                                      |
  - クエリの設定かミューテーションの設定かは置き場所で示し、名前には入れない。定義では `defineQueries` と `defineMutation` のどちらに書くかが置き場所になる
  - 本文やドキュメントでは `onError` を `queries.onError` と書く。`onError` だけでは React や Error Boundary の `onError` と区別できないため
  - 分けておけば、クエリとミューテーションの両方に効き、意味や既定値が違う設定も同じ名前で足せる。例: TanStack の `retry` の既定値は、クエリでは3回、ミューテーションでは0回。この設計は再試行を持たない (取得の節)
  - TanStack も `defaultOptions: { queries, mutations }` と種類ごとに分ける。`defaultOptions` という名前は使わない。`queries` には `refetchOnWindowFocus` と `refetchOnReconnect` のように、クライアント全体にしか書けず、既定値にならない設定も入るため
- クエリの `fn`、`initialPageParam`、`getNextPageParam` と、ミューテーションの `fn`、`invalidates`、`updates`、`awaits` は、定義の中身なので、定義にだけ書く
- 呼び出しの都合で決まる値は呼び出しごとにだけ書く。`predicate`、ミューテーションの `input` と `optimistic` が当たる
  - `optimistic` を呼び出し側に置く理由は楽観的更新の節に書く
- 設定は効く単位の場所と、それより広い場所に書ける。より具体的な場所が優先する。優先する順は画面ごとや呼び出しごとの値、定義、クライアント全体になる
  | 設定 | 効く単位 | クライアント全体 (環境) | 定義 (データの性質) | 画面ごとと呼び出しごと (画面や呼び出しの都合) |
  | --- | --- | --- | --- | --- |
  | `queries.onError` | アプリ全体 | ○ | × | × |
  | `gcTime` | エントリ (表示しているコンポーネントがなくなった後、いつ消すか) | ○ | ○ | × |
  | `toError` | ミューテーション (エラーを値で返すか、エスカレートするか) | ○ | ○ | × |
  | `staleTime` | コンポーネントか1回の取得 (どれだけ古ければ再取得するか) | ○ | ○ | ○ |
  - `staleTime` はコンポーネントごとに判断する値なので、画面ごとに違う値を書いても食い違わない ([TkDodo #25]「`staleTime` is an observer level property」)。フォームの編集中は再取得しない (API の例の `EditTodoPage`、[TkDodo #14]) など、画面ごとに変えたい場面がある
  - `client.query({ ...entry, staleTime })` の `staleTime` はその1回の取得でキャッシュをどう使うかを指定する
  - `gcTime` はエントリに1つしか効かない。画面ごとに書けると、同じエントリに違う値が書かれ、どれを使うかが決まらない。TanStack は `useQuery` ごとに書け、書かれた値のうち最も大きいものを使う。この扱いは [TanStack v6 のロードマップ]でも議論されている。定義の `gcTime` は、大きな一覧で短くする、一覧から埋めた詳細で長くする ([TkDodo #17]) などに使う
  - サーバーでは定義の `gcTime` を使わず、クライアント全体の値 (既定は `Infinity`) だけを使う
    - 定義の `gcTime` は「ブラウザでデータを残す時間」で、データの性質を表す。サーバーで GC をどうするかは環境で決まることなので、クライアント全体の設定で決める
    - 定義の値を使うと、描画後に捨てるクライアントにタイマーが残る。[TanStack v6 のロードマップ]でも、`useQuery` に書いた値がサーバーでも使われる「documented gotcha」として議論されている
    - 長く動かすサーバーのクライアントで GC したい場合は、そのクライアントの `queries.gcTime` で設定する
  - `receiveQueryData` で受け取ったまま一度も読まれないエントリも、クライアント全体の値だけを使う (SSR の節)
- 例外として、`refetchOnWindowFocus` と `refetchOnReconnect` は、クライアント全体にだけ書く。細かい調整は `staleTime` に任せる
  - フォーカスや再接続での再取得を画面ごとに止めるときは、`staleTime: Infinity` を書く。定義では `staleTime` を長くして間隔を空ける。定義の `staleTime: Infinity` はミューテーションの後の既定の invalidate からも外れる (ミューテーションの節)
  - [TkDodo #10] も、再取得のフラグを切るのは意味があると分かっている場面だけにし、たいていは `staleTime` の調整で足りるとしている
  - loader を使わない場合、「表示したときは取るが、タブに戻ったときは取らない」は書けない。`staleTime` は、表示したときとタブに戻ったときに同じ値で効くため。loader を使う場合は、loader で `client.query({ ...entry, staleTime: 0 })` を呼んで毎回取得し、画面では `staleTime: Infinity` にすれば書ける
- 書けない場所に書くと型エラーになる。例: 画面ごとに `gcTime` を書く、`useQuery` や `client.query` に受け付けないプロパティを渡す
- 既定値は TanStack と同じにする。ただし、再試行は持たない (取得の節)
  | 項目                                         | 既定値                                   |
  | -------------------------------------------- | ---------------------------------------- |
  | `staleTime`                                  | 0                                        |
  | `gcTime`                                     | ブラウザでは5分、サーバーでは `Infinity` |
  | `refetchOnWindowFocus`、`refetchOnReconnect` | true                                     |
  - SSR では `staleTime: 0` のままだと、サーバーで取得したデータがブラウザで表示された時点で古いとみなされ、もう一度取得される。TanStack と同じく既定値は 0 のままにし、SSR ではアプリ側で伸ばす (API の例の `makeQueryClient`)
  - 1秒の規則 (Suspense 前提の節) では防げない。サーバーで取得してからブラウザで表示するまでには、通信と hydrate の時間がかかる。1秒を超えることが多い
  - `receiveQueryData` で入れたエントリだけを特別に扱い、最初の表示で再取得しない仕組みは持たない。そのため、`staleTime` を 0 のままにして、hydrate した直後の表示だけ再取得しないことは書けない。再取得せずに使う幅は1秒の規則と `staleTime` の2つで決める
- `staleTime` と `gcTime` に `NaN` を書くと、0 と書いたものとして扱う。`staleTime` を誤って `NaN` にしても、古いデータを表示し続けないため。TanStack も `staleTime` の `NaN` を 0 として扱う (`staleTime || 0`)

### 取得

- クエリの `fn` の戻り値の型がそのまま `data` の型になる
  - `fn` は、失敗したら reject する必要がある。素の `fetch` は 4xx や 5xx で reject しないので、自分で throw する。ky は throw する ([TkDodo #15])
  - `.json<Todo>()` のような型の付け方には、実行時の確認がない ([TkDodo #19] の「lying generics」)。確かめたい場合は、`fn` の中でスキーマで検証する。検証に失敗すると `fn` が reject し、ライブラリは取得の失敗と同じに扱う
  - `fn` が `undefined` を返したら、失敗として扱う (TanStack と同じ)。キャッシュでは、`undefined` が「データがない」を表す。データがないことを返すときは `null` を使う
  - `fn` が `AsyncIterable` を返し、届いた分から表示するストリーミングのクエリは持たない。TanStack v6 で stable になる `streamedQuery` に当たる。`fn` の promise が解決するまで何も表示できないので、AI の返答のように少しずつ届くデータを、届いた分から表示する画面は書けない
- 失敗した取得もミューテーションも、ライブラリは再試行しない。TanStack の `retry` に当たるものは持たず、再試行は通信層に任せる。401 を通信層で扱うのと同じ方針にする (ミューテーションのエラーの節)
  - これがなくて書けない場面はない。通信層で再試行しても、ライブラリには時間のかかる1回の取得に見えるので、suspend、`useIsFetching`、`queries.onError` の動きは変わらない
  - ky は既定で、GET などが 408、413、429、5xx で失敗したときに2回まで再試行し、`Retry-After` も見る。ライブラリでも再試行すると回数が重なる。TanStack の既定の3回と ky の2回が重なると、1回の取得で最大12回のリクエストになる
  - 通信層はステータスコードを見て再試行する失敗を選べる。TanStack の既定の再試行はエラーの中身を見ないので、404 や 403 も再試行する。待ち時間は1秒、2秒、4秒と続き、失敗の確定まで約7秒かかる。その間 Suspense の fallback が出続ける
  - POST などを送るミューテーションは、再試行すると二重に送ることになる。ky が POST と PATCH を既定で再試行しないのも同じ理由
  - 素の `fetch` は再試行もしないので、4xx や 5xx で throw するのと一緒に、再試行も自分で書く。再試行を定義ごとに変えるときは、`fn` の中で通信層の設定を使う。例: ``api.get(`todos/${id}`, { retry: 3, signal })``
  - TanStack や [TkDodo #5] はテストで `retry: false` にして再試行を切る。この設計ではこれも通信層で行う。切らないと、失敗のテストが ky の再試行で待たされる
- `client.query(entry)` は、TanStack の `queryClient.query()` と同じ動きにする
  - キャッシュに新しいデータがあれば (`staleTime` 以内)、取得せず、実行中の取得も待たずに返す。新しいデータがなく、実行中の取得があれば、その結果を返す。どちらもなければ取得し、終わってから返す。失敗したら reject する
  - データの時刻が今より後なら、経過時間を 0 とみなす。サーバーの時計がブラウザより進んでいると、SSR で受け取ったデータの時刻は今より後になる (SSR の節)。経過時間を負のまま比べると、`staleTime: 0` を渡しても取得しない
- prefetch と ensure の専用メソッドは持たない。TanStack も `fetchQuery`、`prefetchQuery`、`ensureQueryData` を `query()` にまとめ、v6 で削除する
  - prefetch は `client.query(entry).catch(noop)` と書く。loader やイベントハンドラで使い、描画の中では呼ばない。`client.query()` はデータが古ければ取得するので、描画のたびに呼ぶと、古いだけで毎回再取得する
  - 失敗を無視するコールバックとして `noop` を公開する。TanStack も `noop` を公開し、prefetch の例で `.catch(noop)` と使う
  - ensure は `client.query({ ...entry, staleTime: Infinity })` と書き、古くてもキャッシュを使う。TanStack は `{ staleTime: "static" }` を使う。違うのは、invalidate されたデータを再取得するかどうかだけ
- 1つのエントリの取得は同時に1つだけにする。取得が必要になったときに実行中の取得があれば、新しく始めずにその結果を待つ。この扱いを、取得を1つにする規則と呼ぶ
  - `client.query()`、`useQuery`、フォーカスや再接続による再取得、`fetchNextPage` のすべてに当てはまる
  - 同時に2つ取得すると、先に始めた取得の遅れたレスポンスが、後から始めた取得の結果を上書きすることがある
  - suspend したコンポーネントは、React が描画をやり直すたびに `useQuery` を呼ぶ。同じ取得の promise を返さないと、描画のたびにリクエストが増える。`use()` に渡す promise も描画のたびに変わり、描画が終わらない
  - TanStack も、実行中の取得がある `fetch()` は、`cancelRefetch` を指定しなければ同じ promise を返す
- 実行中の取得を中断するのは、invalidate、`set`、`remove`、`clear()` だけにする
  - invalidate は中断してもう一度取得する。invalidate の前に始まった取得の結果は、古いデータかもしれないため。待っている側には新しい取得の結果を返す
  - `set` は書いたエントリの実行中の取得を中断するだけで、もう一度は取得しない。`set` の前に始まった取得の結果は、書いた値より古いかもしれないため。待っている側には書いた値を返す。対象は `client.set` と `updates` の `set` で、`optimistic` の `set` はキャッシュに書かないので中断しない
    - 中断しないと、`updates` で書いた値が古いデータで上書きされたまま残る。例: `TodoPage` でフォーカスによる `todoQueries.detail(1)` の再取得が実行中のときに、`updateTodo` が成功し、`updates` が `todoQueries.detail(1)` を書く。`updates` で書いたエントリは invalidate から外れるので (ミューテーションの節)、後から届いた再取得の結果がミューテーションの前のデータのまま残る
    - TanStack の `setQueryData` は実行中の取得を中断しない。TanStack のドキュメントの楽観的更新の例は、上書きを避けるため、`setQueryData` で書く前に `cancelQueries` を呼ぶ
  - `remove` は中断するだけで、もう一度は取得しない。消したデータを取得しても、消す前のデータかエラーしか返らないため (キャッシュを消す操作の節)
  - `clear()` は中断するだけで、もう一度は取得しない (キャッシュを消す操作の節)
  - 表示しなくなっても中断せず、結果はキャッシュに入れる。マウントされないまま suspend したコンポーネントが表示されなくなっても、ライブラリには分からないため (Suspense 前提の節の1秒の規則と同じ)。TanStack はエントリを使うコンポーネントがなくなったときに、`signal` を読んだ取得だけを中断する
- invalidate は範囲の中のエントリを stale にする。表示中か取得中のエントリはすぐに再取得する。それ以外は次に表示したときに再取得する
  - 再取得の API は invalidate だけにする。TanStack の `refetch` と `refetchQueries` に当たるものは持たない。ミューテーションの後、「更新」ボタン、Error Boundary からのリトライが、同じ仕組みで動く
  - loader やイベントハンドラでデータを受け取るときは、`client.query()` を使う。`client.query()` は `staleTime` を呼び出しごとに決められるので、loader で毎回取得するときは `staleTime: 0` を渡す (オプションを書く場所の節)
  - 取得中のエントリも再取得する点は、TanStack と違う。TanStack の `invalidateQueries` は表示中のクエリだけを再取得し、取得中のクエリは、結果が届くと invalidate の印を消す
  - invalidate したデータは、新しいデータが入るまで、`staleTime` 以内でも古いとみなす。再取得に失敗しても古いままで、次に `client.query()` を呼んだときや表示したときに再取得する。TanStack も再取得に失敗したデータを invalidate された状態に戻す
- `client.invalidate()` の promise は表示中か取得中のエントリの再取得が終わった時点で解決する。再取得に失敗しても、`predicate` が throw しても reject しない
  - 「更新」ボタンでは、transition の中で `await` すると、再取得が終わるまで `isPending` を示せる
  - reject しないのは、失敗がすでに `queries.onError` に届くため。1つの promise の reject では、どのエントリが失敗したかが分からない
  - もう1つの理由はtransition の中で `await` した promise が reject すると、React が Error Boundary の fallback を表示するため。上の「更新」ボタンがこの書き方になる
  - TanStack の `invalidateQueries` も、再取得が終わった時点で解決する。`throwOnError` を渡したときだけ reject する。この設計はこのオプションを持たない
- オフライン対応は持たない。オフラインの間の取得はほかの失敗と同じに扱う。そのため、次の3つは書けない
  - オフラインの間は取得を止め、つながったら続ける。TanStack の `networkMode` に当たる ([TkDodo #13])
  - キャッシュを保存し、読み込み直した後に使う。TanStack の `persistQueryClient` に当たる
  - オフラインの間のミューテーションを保存し、つながった後に送る。TanStack の `resumePausedMutations` に当たる

### キャッシュの変更の届け方

- クライアントから React 層への通知はデータの変更 (`useQuery` と `useQueries`) と取得中かどうかの変化 (`useIsFetching`) の2つの経路に分ける。どちらの経路のフックも購読した値を React の state に持ち、通常の変更は `startTransition` の中で書き込む。キャッシュの変更の購読には `useSyncExternalStore` を使わない
  - `useSyncExternalStore` の更新は transition に参加できず、常に同期で描画される。[React Labs (2025-04)] の記事は、`useSyncExternalStore` を使うと transition などの並行機能から外れ、表示中の内容が Suspense の fallback に置き換わると書いている
  - state に書けば、キャッシュの変更は React の state の更新と同じに扱われる。Action の中で起きた変更は、その Action が終わるのと同時に画面に出る。楽観的更新に使う `useOptimistic` は、この形を前提にしている (楽観的更新の節)
  - 外部のストアを transition に参加させる React の API はまだ安定版にないため、今は現行の React で動く形にする。データと取得状態の経路とフックを分けておけば、その API が出たときに、フックの形を変えずに内部だけを置き換えられる見込みがある (`CONCURRENT_STORES.md`)
- 実行中の Action があると、transition の中で届けた変更は、実行中の Action がすべて終わるまで画面に出ない。React が実行中の transition をまとめて扱うため (react.dev の `useTransition` の注意書き)
  - 例: 長いアップロードを Action で送っている間は、ほかのクエリの再取得の結果も画面に出ない
  - ミューテーションを同時に行っても、表示が古い値に戻らないのは、この性質のため (楽観的更新の節)
- `useQuery` と `useQueries` に届く変更は次の規則で扱う
  - データが変わったときだけ `startTransition` の中で届ける。構造共有で `data` が前と同じオブジェクトのままの書き込み、データがある状態での再取得の失敗、取得の開始、`remove` では通知しない
  - `client.clear()` でデータを消したことだけは transition の外で届ける。transition の中で届けると、React は再取得が終わるまで消す前の内容を表示し続けるため、消したデータを残さないようすぐに suspend させる
    - 消したエントリへ `clear()` と同じ microtask の間に書いた値も、消したことと一緒に transition の外で届く
- `useIsFetching` は対象スコープに取得中のエントリがあるかどうか (`boolean`) を購読し、次の規則で扱う
  - 取得が始まって `false` から `true` に変わるときと、`client.clear()` で実行中の取得が中断されて `false` に変わるときは、transition の外で届ける。Action の実行中でも取得中であることをすぐ示し、`clear()` の後には取得中の表示を残さないため
  - 通常の取得の終了 (取得の完了、`set` や `remove` による中断) で `true` から `false` に変わるときは、`startTransition` の中で届ける。新しいデータの表示や Action の完了と同じ描画で取得中の表示を消すため
  - `useIsFetching` は受動的な購読であり、suspend せず、取得を始めない。エントリを表示中とはみなさないため、GC を止めず、invalidate やフォーカス・再接続による再取得の対象にもしない
  - サーバーでの描画ではハイドレーションの食い違いを防ぐため常に `false` を返す
- `useQuery`、`useQueries`、`useIsFetching` はいずれも描画時点のキャッシュの最新の値から表示を始める。最初の描画からマウントまでの間にキャッシュが変わった場合も、マウントしたときに同じ規則で届けて取りこぼさない
  - `useQuery` と `useQueries` では、データが消えていれば (`clear()` か、表示していないエントリの `remove`) transition の外、それ以外のデータ変更は transition の中で届ける
  - 例: Action の実行中に、古いエントリを表示する `useQuery` と同じエントリを見る `useIsFetching` を同時にマウントする。`useQuery` がマウントしたときに再取得を始めると、`useIsFetching` は描画の後に始まったこの取得をマウントしたときに受け取り、Action の終わりを待たずに `true` になる
- transition の待機中にデータが消えたエントリがある場合は、消えたデータをコミットせず描画し直して再取得を待つ
  - 兄弟コンポーネントや `useQueries` のうち、1つ目がキャッシュのデータで描画された後、別のエントリの取得を transition で待っている間に1つ目のデータが消えることがある (`client.remove` や `client.clear`)。そのままコミットすると消えたデータが画面に出た直後に Suspense の fallback に置き換わるため、コミット前にデータの有無を確かめ、消えていれば transition のまま描画し直して再取得を待つ
  - この確認には購読しない `useSyncExternalStore` を使う。値の変更ではなくデータの有無だけを見るので、通常の再取得や Action の実行中には反応しない
  - React が Suspense の中身の表示を遅らせている間は、この確認が働かない。React は fallback を出してから 300 ms の間、再試行の描画が終わってもコミットを遅らせ、確認は描画が終わったときにだけ行うため (React の動き)。この間に、まだマウントしていないコンポーネントのエントリが `client.remove` か `client.clear` で消えると、消えたデータが一度コミットされ、すぐに fallback に戻る。消えるデータを読むコンポーネントが画面にない状態で `clear()` すれば起きないので、ログアウトでは画面を切り替えてから `clear()` する (キャッシュを消す操作の節)
- Action の実行中に transition の外でマウントした `useQuery` は、同じエントリを前から表示しているコンポーネントと表示が違うことがある。前から表示しているコンポーネントには、実行中の Action がすべて終わるまでキャッシュの変更が出ないため。Action がすべて終わると揃う。例: Action の実行中に `useState` で開いたモーダル
  | 違いが出る値 | 前から表示しているコンポーネント | 新しく表示した `useQuery` |
  | --- | --- | --- |
  | 成功したミューテーションの、再取得で届いた結果 | 楽観的な値。`confirmed` と比べると未確定 | 再取得の結果。`confirmed` と比べると確定 |
  | `fn` か再取得が失敗したミューテーションの結果 | 楽観的な値が残る | 楽観的な値を含まない |
  | Action と関係のないキャッシュの変更 (フォーカスによる再取得など) | 変わる前の値 | 変わった後の値 |
  - transition の中でマウントした `useQuery` は、前から表示しているコンポーネントと同じ描画で出るので、表示は違わない。例: ルーターの画面の移動
  - `useSyncExternalStore` で購読すれば、この食い違い (tearing) を React が防ぐ。この設計は防がない

### Suspense 前提

- `useQuery` は Suspense 前提にする。そのため、次の4つの制約が生じる
  | 制約 | 対処 |
  | --- | --- |
  | 互いに依存しない取得が順番待ちになる (ウォーターフォール) | `useQueries`、コンポーネントを兄弟に分ける、loader で取得を始める |
  | `enabled` で取得を止められない | 条件付きの描画 |
  | transition の外でエントリを変えると、表示が fallback に置き換わる | transition |
  | マウントする前に suspend したコンポーネントは、取得が終わると最初から描画し直される | 1秒の規則 |
- ウォーターフォールは、データを読むコンポーネントが、別のデータを読むコンポーネントの祖先にあると起きる。suspend したコンポーネントは戻り値を返さないので、戻り値の中のコンポーネントは描画されない。そのため、子孫の取得は祖先のデータが届くまで始まらない
  - データを読むコンポーネントが3段に重なれば、3回の取得を順に待つ。間にあるデータを読まないコンポーネントは、待ち時間を増やさない
  - 1つのコンポーネントで `useQuery` を続けて呼んだ場合も同じ。suspend した呼び出しより後ろは実行されない
  - `lazy` で読み込むコンポーネントは、コードが届くまで描画されない。その中の `useQuery` はコードを待ってから取得を始める
  - 祖先かどうかは描画される木の中の位置で決まり、要素を作った場所では決まらない。`children` で外から渡しても、祖先が suspend すれば描画されない
  - Suspense の境界をどう置いても、祖先と子孫の順番待ちは変わらない。境界が決めるのは、待つ間に何を表示するかだけ
  - 子孫の `input` が祖先の `data` で決まる場合は、本当に依存しているので、ブラウザからの取得では順番待ちを避けられない。往復を減らすには、祖先のレスポンスにデータを含め、祖先の `fn` の中で `context.client.set` で入れる。一覧の `fn` で詳細を埋める push ([TkDodo #17]) と同じ書き方になる
- ウォーターフォールの対処は場面で使い分ける
  | 場面 | 対処 |
  | --- | --- |
  | 1つのコンポーネントで複数のエントリを読む | `useQueries` |
  | 子孫を描画するのに、祖先のデータが要らない | コンポーネントを分けて兄弟にする |
  | ルートに入った時点で取得を始めたい | loader で `client.query()` を呼ぶ (ルーターとの連携の節) |
  | 祖先と子孫の関係が残る。子孫が `lazy`、子孫を描画するかが祖先のデータで決まる、表示の順番を守りたい | loader かイベントハンドラで `client.query()` を呼ぶ |
- 兄弟にするとは、データを読むコンポーネントを、互いに祖先にも子孫にもならない位置に並べることを指す。共通の祖先がデータを読まなければ suspend しないので、React は両方を描画する
  - 境界を分けて並べると、両方の取得が同じ描画で始まる。同じ境界に並べると、React は1つ目が suspend した時点で fallback を表示し、その後に残りを描画して取得を始めさせる (React 19 の pre-warm)。残りの取得は、1つ目の取得が終わるのを待たない
  - 境界を分けると、届いた順に表示されるので、todo のタイトルより先にラベルの一覧が表示されることがある。同じ境界にすると、遅いほうを待って一緒に表示される
- `useQueries` はエントリの配列を第1引数で受け取り、すべてを並行して取得する。suspend とエラーの扱いは各要素について `useQuery` と同じ
  - 戻り値は `useQuery` と同じ結果をエントリの順に並べた配列にする。形は TanStack の `useSuspenseQueries` と同じ
  - 配列で受け取るので、数が変わるクエリにも使える。例: `useQueries(ids.map((id) => todoQueries.detail(id)))`
  - クエリごとのオプションは `useQuery` と同じく各要素をスプレッドして書く。第2引数には全体に効くオプションだけを置くので、エントリのプロパティと重ならない
  - 主な値を第1引数、オプションを第2引数で受け取る形は、スコープを受け取る API と同じ。TanStack のフックはどれもオブジェクト1つを受け取るので、`{ queries }` で包む
  - すべてが揃うまで suspend するので、先に届いたものから表示したい場合は、兄弟に分ける
- 描画の中で suspend せずに取得だけを始めるフックは持たない。TanStack の `usePrefetchQuery` に当たる。そのため、祖先の描画の中で子孫の取得を先に始めることは書けない。今は loader かイベントハンドラで `client.query()` を呼ぶ
- `useQuery` は、`enabled`、`skipToken`、null のような取得を止める手段を持たず、今後も足さない。TanStack の `useSuspenseQuery` と同じ
  - 条件付きのクエリは条件付きの描画で書く。依存するクエリは順に `useQuery` を呼ぶ。前の `data` は必ずあるので、`enabled: !!user` は要らない。画面に出さずに一度だけ取得するなら、`client.query()` を使う
  - null を受け付ける形はオーバーロードで足せるが、足さない。「`data` は必ずある」に例外ができ、suspend と `undefined` の2つの動きが同じフックに混ざるため。TanStack は2つの動きを混ぜないために、`useQuery` と `useSuspenseQuery` を分けている
  - TanStack には Suspense を使わない `useQuery` もあるが、この設計は持たない。fate と同じく Suspense 専用とする
  - [TanStack v6 のロードマップ]も、止めておく状態を減らす方向にある。`enabled` を削除して `skipToken` に寄せる案があり、手動の取得には `queryClient.query()` を使う
- 表示中のコンポーネントのエントリが transition の外で変わると、表示中の内容が fallback に置き換わる (React の仕様)。対処はアプリが行う。ライブラリは対処の方法をドキュメントに書く
  | エントリを変える更新の出どころ | 対処 |
  | --- | --- |
  | 自分の `useState` (ボタン、タブなど) | `startTransition` で囲む |
  | 検索欄など、リクエストを減らしたい入力 | 待つ処理ごと transition に含めるデバウンス ([uhyo「Async React時代の宣言的UI 2」]) |
  | 入力のたびに取得してよい入力 | `useDeferredValue`。新しい結果が届くまで前の結果を表示し続ける。リクエストは減らないので、減らしたい場合は上の行の対処を使う。計算が重いだけの場面では、デバウンスの代わりになる ([uhyo「Async React時代の宣言的UI」]) |
  | transition を使わないライブラリ (URL の状態、`useSyncExternalStore` を使うストアなど) | `useDeferredValue` (react.dev の `useSyncExternalStore` の注意書きと同じ) |
- コンポーネントはエントリの結果を、結果の時刻から1秒の間そのまま使う。この扱いを1秒の規則と呼ぶ
  - データの時刻は、取得が終わった時刻か、`set` で書いた時刻にする。失敗の時刻は、取得が失敗した時刻にする。`set` で書いた時刻も起点にするので、`updates` で書いたエントリを直後に表示しても、再取得しない
  - suspend したコンポーネントは、取得が終わってから表示される。`staleTime: 0` のままだと、表示した時点でデータが古いとみなされ、もう一度取得する。`gcTime` が短すぎると、表示する前にエントリが消え、また suspend する
  - 一度もマウントされないまま suspend したコンポーネントは、取得が終わると最初から描画し直される (React のドキュメント)。そのため、ライブラリには、その表示が取得を待っていたものかどうかが分からない。見分ける代わりに、結果の時刻からの時間で決める
  - データは、`staleTime` が1秒より短くても、1秒の間は古いとみなさない。表示するときも、フォーカスや再接続で古さを判断するときも同じ。1秒を過ぎたら、`staleTime` で判断する
  - データのない失敗にも当てはめる。扱いはクエリのエラーの節に書く
  - `gcTime` は、1秒より短く書いても1秒にする
  - invalidate は1秒の規則より優先する。1秒以内のエントリでも、invalidate されれば再取得する
  - `client.query()` には当てはめない。`client.query()` に渡す `staleTime` は呼び出しごとの指定のため (オプションを書く場所の節)
  - 1秒という値は TanStack と同じにする。TanStack は Suspense のとき、`staleTime` と `gcTime` を最低1秒にする (`ensureSuspenseTimers`)。`staleTime` そのものを引き上げるので、フォーカスや再接続にも効く。SWR は同じキーの取得を2秒の間まとめる (`dedupingInterval`)
  - Apollo は、suspend したコンポーネントがマウントして使うまで、取得の結果を取っておく。使われなければ、取得が終わってから30秒で捨てる。この方法なら、表示までに1秒以上かかっても余分に取得しない。ただし、失敗には使えない。エラーを throw したコンポーネントはマウントしないため。この設計は成功と失敗を1つの規則で扱うため、時間で決める
- `initialData` は持たない。TanStack の `useSuspenseQuery` は受け付ける。`placeholderData` は、`useSuspenseQuery` と同じく持たない
  - 一覧から詳細を埋めるのは、一覧の `fn` の中で `context.client.set` を使う push だけにする ([TkDodo #17])。一覧を取得した時刻がそのまま詳細の時刻になり、`initialDataUpdatedAt` のような鮮度の指定が要らない
  - 一覧の要素の型が詳細と違うなど、push を使えない場面もある。詳細を表示するときに一覧のキャッシュから探す pull は、Suspense の fallback の中で `client.get` を読めば書ける。`client.get` はキャッシュの変更を追わないが、fallback を表示した時点の一覧で足りる (React Compiler の節)。キャッシュに入れる仕組みを2つ持たない

### キャッシュを消す操作

- 表示中のエントリのデータを消すのは `client.clear()` だけにする
  - ほかの操作は表示中のエントリのデータを消さない。invalidate はデータを残して再取得する。再取得に失敗しても、古いデータを返す。GC は表示中のエントリを対象にしない。`remove` は表示しなくなるまでデータを残す。`client.set` は `undefined` を入れられない。今後 API を足すときも、この性質を守る
  - TanStack の `resetQueries` に当たるものは持たない。よくある用途である Error Boundary からのリトライは、invalidate で足りる
- `client.remove` と `updates` の `remove` は、サーバーで消したデータのエントリを消す。表示していないエントリはすぐに消す。表示中のエントリはデータを残し、表示しなくなった時点で消す
  - `remove` したエントリは invalidate しない。invalidate すると、表示中なら再取得し、サーバーが 404 を返すと失敗が `queries.onError` に届く。例: 詳細の画面 (`TodoPage`) で todo を消したとき
  - 表示中のエントリのデータをすぐに消すと、表示しているコンポーネントが suspend して再取得し、その失敗が Error Boundary に届く。表示しなくなるまで待てば、画面を移るまで消す前のデータを表示し続ける
  - 消えるまでは再取得しない。invalidate、フォーカス、再接続のどれでも同じ。実行中の取得も中断する。消したデータを取得しても、消す前のデータかエラーしか返らないため。`client.query()` で待っている側にはキャッシュに残っているデータを返し、データがなければ reject する
    - 無限スクロールのクエリの `fetchNextPage()` も次のページを取らずに終わる。取得したページを書くと、`remove` を取り消すため
  - `remove` したエントリに `set` で書くと、`remove` を取り消す。サーバーで同じデータを作り直した場合のため
  - エントリだけを受け取る。消すのはサーバーで消えた1件で、`input` から作れるため。定義を受け取れると、消えていないエントリも、表示している間は再取得しなくなる
    - そのため、消したデータに紐づくエントリを、`input` が分からないまま消すことはできない。今は既定の invalidate に任せる。表示していなければ stale になり、次に表示したときに再取得する
  - `client.remove` はミューテーションの外で削除を知ったときに使う。例: WebSocket で削除の知らせを受け取ったとき。fate ではサーバーが `live.delete` で知らせる
  - 権限を外したデータのように、サーバーで消していなくても取得できなくなったデータにも使える
  - TanStack の `removeQueries` はすぐに消し、消すクエリの実行中の取得を中断する (`Query.destroy`)。範囲はフィルタで受け取る。fate の `delete: true` は消したレコードを含む一覧からも外す。fate はキャッシュを正規化しているため。この設計では、一覧は既定の invalidate で再取得する
- `clear()` は、表示中のエントリも含めてすべて消す。ログアウトのときに、個人のデータを残さないため
  - 消したことは transition の外で届ける (キャッシュの変更の届け方の節)。そのため、消えたエントリを表示しているコンポーネントは、すぐに suspend して再取得する
  - ログアウトでは画面を切り替えてから `clear()` する。`clear()` の代わりに、ページを読み込み直してもよい
  - 楽観的な値を持つ `useQuery` は、再取得が終わっても、実行中の Action がすべて終わるまで fallback を表示する。画面を切り替えてから `clear()` すれば、消えたエントリを表示するコンポーネントがないので起きない
    - 例外として、その間にコンポーネントが transition の外で描画し直されると、Action の途中でもキャッシュのデータを表示する。例: 親の state の変更。`clear()` でデータが消えたコンポーネントは、新しく表示したコンポーネントと同じく、描画のたびにキャッシュの最新の値を読むため (キャッシュの変更の届け方の節)。`clear()` の前に始まったミューテーションの楽観的な値は当てない
      - React Compiler を使うアプリでは、親の state が変わっても、props の変わらない子は描画し直されない。親の state の変更でこの例外が起きるのは、子の props が変わる場合だけ
    - 楽観的な値がない `useQuery` も、`react` から import した `startTransition` で始めた Action の実行中は、Action が終わるまで fallback を表示する。`useTransition` の `startTransition` で始めた Action では、再取得が終わると、Action の実行中でもデータを表示する
- `clear()` の前に始まった取得とミューテーションは、`clear()` の後のキャッシュを変えない。変えると、`clear()` の後のキャッシュに、ログアウトの前のユーザーのデータが混ざる
  - 実行中の取得は中断し、その結果はキャッシュに入れない。中断しないと、`clear()` の後に suspend したコンポーネントが、`clear()` の前に始まった取得を待つ (取得を1つにする規則)。`client.query()` で待っている側には reject を返す
    - TanStack もキャッシュから消すエントリの実行中の取得を中断する (`Query.destroy`)
  - 実行中のミューテーションの `fn` は中断しない。送った変更は、中断してもサーバーで取り消せないため。`fn` が成功しても、`updates` も invalidate もしない (ミューテーションの流れの 4)。呼び出し側には `MutationResult` を返す
    - クライアントは持っている updater を捨てる。`clear()` の後に表示した `useQuery` には当てない
    - ミューテーションが再取得を待っている間に `clear()` した場合は、`clear()` がその再取得を中断する。ミューテーションはそのまま終わる
    - invalidate もしないのは、`clear()` の後のキャッシュには `clear()` の後に取得したデータしかないため
    - TanStack の `clear()` は実行中のミューテーションを止めない。`useMutation` の `onSuccess` もそのまま実行される。`onSuccess` には何でも書けるので、ライブラリには、飛ばすとどの処理が実行されなくなるか分からない。`updates` はキャッシュに書くだけの同期的な関数なので、飛ばしても、キャッシュに書かないこと以外は変わらない

### キャッシュのデータは書き換えない

- キャッシュに入ったデータは、ライブラリもアプリも書き換えない。変えるときは、新しいオブジェクトを作って書く。`set` の updater と `optimistic` の updater も、`old` を書き換えずに新しい値を返す
  - 次の仕組みがこの前提に頼る
    - 構造共有。中身の変わらない部分に前のオブジェクトを使い回すので、書き換えると、そのオブジェクトを使うすべての場所が変わる (再描画を減らす仕組みの節)
    - データの変更通知。構造共有の結果が前と同じオブジェクトなら `useQuery` に通知しないため、書き換えた値は変化として見えない (再描画を減らす仕組みの節)
    - `confirmed` との比較。オブジェクトが同じかどうかで、未確定かどうかを判断する (楽観的更新の節)
  - 書き換えても例外は出ない。同じエントリを表示している別の部品にも、次に描画したときに書き換えが出る。再描画の判断と未確定の印は、書き換えを変化とみなさない
    - React Compiler を使うアプリでは、次に描画しても書き換えが出ない部分がある。Compiler は、オブジェクトが前と同じなら、そのオブジェクトから作った前の結果を使うため (React Compiler の節)
- 開発中はキャッシュに入るデータを凍結する (`Object.freeze`)。書き換えようとした場所で例外が出る
  - 凍結するのは、`fn` が返したデータ、`set` で書いたデータ、`receiveQueryData` で受け取ったデータ。普通のオブジェクトと配列を、中までたどって凍結する。`Date` などのほかのオブジェクトは凍結しない。凍結すると、内部の状態を書き換えるクラスが動かなくなるため
  - `set` に渡したオブジェクトも凍結する。キャッシュはそのオブジェクトをそのまま持つので、渡した後にアプリが書き換えると、キャッシュも変わるため
  - すでに凍結したオブジェクトはたどらない。構造共有で使い回した部分は凍結済みなので、書き込みのたびにたどるのは、変わった部分だけになる
  - 入れ子が 500 段より深い部分は凍結しない。上限は構造共有と同じ (再描画を減らす仕組みの節)
  - 例: `todos.sort(...)` は開発中に例外になる。並べ替えるときは、`[...todos].sort(...)` のように写してから並べ替える。渡したデータを書き換えるライブラリ (表やグラフなど) に渡すときも同じ
  - 本番では凍結しない。開発中かどうかは `process.env.NODE_ENV` で判断し、`"production"` 以外を開発中とみなす。React と同じく、バンドラがこの式を置き換える前提にする。テストでは `"test"` になるので凍結し、テストが書き換えに気づける
  - Immer は作った状態を凍結し、Valtio のスナップショットも凍結されている。Redux Toolkit は状態の書き換えを検出して例外を投げるミドルウェアを既定で入れる。TanStack Query は凍結しない

### 再描画を減らす仕組み

- 構造共有は常に有効にする (TanStack と同じ)。再取得の結果のうち中身が変わっていない部分は、前のオブジェクトを使い回す
  - `set` で書いた値にもかける (TanStack と同じ)。`updates` で一覧を丸ごと書いても、変わっていない項目は前のオブジェクトのままになる。その代わり、`client.get()` は `set` に渡したオブジェクトそのものを返すとは限らない
  - 構造共有の結果が前の `data` と同じオブジェクト (`Object.is`) であれば、クライアントは `useQuery` と `useQueries` の購読者へ通知しない。中身が変わっていない再取得ではコンポーネントは再描画されない
  - 構造共有が比べるのはキャッシュの前の値で、コンポーネントが表示している値ではない。React は Action が止めた更新を Action の終わりにまとめて当てるので、Action の実行中に `data` が変わってから元と同じ中身に戻ったコンポーネントは、Action が終わるときに描画する。このとき `data` がオブジェクトなら、前と中身が同じ新しいオブジェクトになる。表示は正しい
  - 使い回せるのは普通のオブジェクトと配列だけ。`Date` などは毎回新しいオブジェクトになる。再描画が増えるだけで、表示は正しい
  - 入れ子が 500 段より深い部分は比べずに、新しいデータをそのまま使う (TanStack と同じ)。比べる処理は入れ子を1段ずつたどるので、上限がないと深いデータでスタックがあふれる
  - 構造共有を切る `structuralSharing: false` は持たない。そのため、レスポンスが大きく、比べる処理で遅くなる場合も切れない。TanStack のドキュメントも切る場面としてこの場合を挙げている
- 購読する状態ごとにフックと通知経路を分ける。`useQuery` は `{ data, confirmed }` (無限スクロールでは `fetchNextPage` と `hasNextPage` も) を普通のオブジェクトとして返し、getter によるプロパティ追跡は持たない。`confirmed` は楽観的更新の節に書く
  - 取得中かどうかは `useIsFetching(scope?)` に分けている。取得のたびに変わる状態とデータ本体でフックと経路を分ければ、データだけを読むコンポーネントは取得の開始や終了、再取得の失敗では再描画されず、getter による追跡も要らない
  - React の Concurrent Stores ([React PR #38728]) もセレクタを持たず、ストアを分けて購読する前提である。同期で出す更新は別の API (`createOptimisticStore`) で扱う予定とされている。置き換えの見込みはキャッシュの変更の届け方の節に書く (`CONCURRENT_STORES.md`)
  - 次の3つのコンポーネントは、`data` が変わらないまま、もう1回描画することがある。表示は正しい
    - エントリを切り替えたコンポーネント。state が新しいエントリに追いつくときに描画する
    - エントリを切り替えて fallback を表示している間に `clear()` が呼ばれ、表示し直したコンポーネント。購読は表示し直した後の effect で新しいエントリに移るため、それまでに前のエントリが消えたことが届くと描画する
    - Action の実行中に `clear()` の後で表示し直したコンポーネント。Action が止めた state が追いつくときに描画する
- `useQuery` は `select` を、`useQueries` は `select` と `combine` を持たない
  - コンポーネントの中で `data` から直接プロパティを取り出し、派生値の計算と再描画の抑制は React Compiler のメモ化に任せる。構造共有で変わっていない部分オブジェクトの参照が保たれるため、React Compiler は必要な部分だけを再計算・再描画する
  - React Compiler を使わないアプリや、重い派生計算を共有したい場面では、`data` の参照が安定しているため、アプリ側で `useMemo` や `WeakMap` を使ったメモ化を書いて対処する
  - `select` がなくて書けない場面: React Compiler を使わないアプリで、キャッシュのあるフィールドが変わったときに、別フィールドだけを読むコンポーネント本体の関数実行そのものを止めること (`useMemo` や `WeakMap` は計算を省くが、コンポーネント本体の再実行は止めない)。この設計では React Compiler と小さなコンポーネント分割に任せ、ライブラリの購読を単純に保つ
  - `useQueries` の `combine` も同じ理由で持たない。Suspense 前提なので `isPending` をまとめる必要がなく、`data` を集めるだけなら描画の中で `map` すればよい
  - fate は宣言したフィールドだけを view で受け取り、Solid は読んだ箇所だけを更新する。React では Concurrent Stores と React Compiler がその仕組みを受け持つ

### React Compiler

- アプリが React Compiler を使っても使わなくても、同じに動く。`useQuery` や `useIsFetching` を使うコンポーネントに `"use no memo"` は要らない
  - Compiler はコンポーネントとフックを、前の描画と値が同じなら前の結果を使う形に書き換える。値が同じかは、オブジェクトそのものか、描画の中で読むプロパティで比べる
  - Compiler はフックの戻り値と引数を、書き換わらないものとみなす ([Return values and arguments to Hooks are immutable])。同じオブジェクトのまま中身が変わる値を描画の中で読むと、Compiler は値が変わっていないとみなし、前の結果を使い続ける。React のドキュメントはこの性質を interior mutability と呼ぶ ([incompatible-library])
- `useQuery` と `useQueries` は getter がなく中身も変わらない普通のオブジェクトを返す。結果のプロパティはその描画の時点の値で、後から読んでも変わらない。そのため、Compiler がオブジェクトで比べても、プロパティで比べても、前の結果を使い続けることはない
  - 結果を丸ごと子のコンポーネントに渡しても、子は新しい値で描画される
  - `data` から直接プロパティを取り出す書き方は Compiler と相性がよい (再描画を減らす仕組みの節)
  - 結果のオブジェクトを `useEffect` の依存配列に入れると、描画のたびに effect が動く。依存配列には分割代入した値を入れる。TanStack Query も結果を描画のたびに作り、ESLint のルール `no-unstable-deps` で、結果を依存配列に入れないよう求める
- `fetchNextPage` と、`useMutation` の `mutate` と `action` は、同じ関数を返し続ける。`fetchNextPage` はエントリとクライアントが変わるまで、`mutate` と `action` はミューテーションの定義とクライアントが変わるまで同じになる。どれも描画に使う値を返さないので、Compiler が関数を使い回しても、古い値は表示されない
- クライアント (`useQueryClient()` の戻り値) は、同じオブジェクトのまま中のキャッシュが変わる。クライアントとエントリが同じ間、Compiler は描画の中で呼んだ `client.get` の戻り値を使い回す。そのため、キャッシュが変わっても、最初に読んだ値を表示し続ける。キャッシュの変更に合わせて表示を変える値は `useQuery` で読む
  - Compiler がなくても、描画の中の `client.get` はキャッシュの変更を追わない。ほかの理由で描画し直されたときに読み直すだけ
  - Suspense の fallback の中の pull (Suspense 前提の節) も `client.get` で書ける
  - イベントハンドラ、effect、loader の中で呼ぶクライアントのメソッドは、呼んだ時点のキャッシュを使う。Compiler が関数を使い回しても、関数の中の呼び出しは関数を呼んだときに実行される
- `useQuery` や `useIsFetching` を包む関数は名前を `use` で始める。始めないと、Compiler はその関数をフックではない関数とみなし、引数が変わらない間は呼び出しを省く。省いた描画ではフックが呼ばれない ([TanStack #9977])
- ライブラリは Compiler で事前にコンパイルせずに配る。React のドキュメントは、事前にコンパイルすれば Compiler を使わないアプリでもライブラリのコンポーネントが memo 化されるとして、ライブラリに事前のコンパイルを勧める ([Compiling Libraries])
  - コンパイルしても省ける処理がない。`useQuery` の結果は描画のたびに作るので、Compiler は結果を使い回せない。ライブラリのフックは JSX を返さず、JSX を返すのはアプリの根元に置く `QueryProvider` だけ。アプリのコンポーネントは、アプリの Compiler が memo 化する
  - `useQuery` や `useIsFetching` は描画の中でクライアントからキャッシュの最新の値を読む。Compiler は同じクライアントから読む値を書き換わらないものとみなすため、ライブラリの内部実装をコンパイルする前提に合わない
  - Compiler が値を比べて前の結果を使い回す処理を足す分だけ、バンドルが大きくなる
  - 事前にコンパイルしないことで書けなくなる場面はない
  - React Compiler の作業部会は、アプリは自分のコードだけをコンパイルし、ライブラリのコードはコンパイルしないことを勧める ([React Compiler WG #10])。そのため、ライブラリのコードはコンパイルされない前提で書く
  - TanStack Query も事前にコンパイルしない

### クエリのエラー

- クエリのエラーは変換せず、どの経路でも元のエラー (`unknown`) のまま扱う
  - 経路は Error Boundary、`client.query()` の reject、`queries.onError` の引数の3つ
  - TanStack、fate、Solid Router は、どれもクエリのエラーを変換しない
- `useQuery` はデータがないときだけエラーを Error Boundary に投げる (TanStack の `useSuspenseQuery` の既定の `throwOnError` と同じ)
  - この条件はライブラリが決め、変更できない。アプリはエラーをどこで扱うかを Error Boundary の置き場所で決める
  - データがある状態で再取得に失敗した場合は、古いデータを返し続け、`queries.onError` に通知する
  - Action の実行中に transition の外で suspend したコンポーネントは、その取得が失敗すると、Action の実行中でも Error Boundary を表示する。ただし、そのコンポーネントの transition の更新が Action の中で止められているときは、Action が終わるまで表示しない (React の動き)
- `useQuery` の結果に `error` は含めない。結果の形は再描画を減らす仕組みの節に書く
  - Suspense 前提では、データがない初回の失敗は Error Boundary に届く。データがある状態での再取得の失敗は、[TkDodo #11] が示すとおり表示中の画面を失わずにトーストなどで知らせる用途が中心であり、`queries.onError` (`hasData: true`) で1か所にまとめられる
  - `useQuery` の結果に `error` を含めると、`data` が変わっていない再取得失敗でもすべての `useQuery` が再描画される。getter によるプロパティ追跡を持たない設計では、エラーを読まないコンポーネントまで再描画される
  - `useQuery` に `error` がなくて書けない場面: すでにデータを表示している特定のコンポーネントの中にだけ、直近の再取得エラーのインライン表示を出したい場合。今は `queries.onError` からトーストやアプリ側のストアへ渡して表示する。必要になった場合も、受動的な別フック (例: `useQueryError(entry)`) として今の書き方を壊さずに後から足せる
- `createQueryClient` の `queries.onError` で、クライアント全体のエラーコールバックを登録できる。TanStack の `QueryCache` の `onError` に当たり、名前も同じにする
  - シグネチャは `(error: unknown, { entry, hasData }) => void`。`entry` は失敗したエントリで、`client.get` や `invalidate` などにそのまま渡せる
  - TanStack の `query` (キャッシュ内の Query オブジェクト) は渡さない。キーや内部状態を公開 API にしないため。同じ名前だと `query.state` のように誤解されるので、名前も `entry` にする
  - TanStack の `query.state.data !== undefined` に当たる判定は `hasData` で渡す。`client.get(entry)` でも判定できるが、最も多い使い方なので引数で渡す
  - 取得が失敗した時点で、使っているコンポーネントの数に関係なく1回だけ呼ぶ
  - `queries.onError` が throw したときの扱いは、アプリが渡した関数の例外の節に書く
- データのないまま失敗したエントリは、失敗から1秒の間、表示しようとすると、再取得せずにエラーを throw する。1秒を過ぎると、次に表示するときに再取得する (Suspense 前提の節の1秒の規則)
  - 失敗の直後の再描画で再取得すると、失敗するたびにまた再取得するので、無限ループになる
  - 別の画面から戻ったときや、境界の中で後から表示したときも、1秒を過ぎていれば再取得する
- Error Boundary からのリトライもほかの再取得と同じく invalidate で行う (取得の節)。`onReset` で `client.invalidate()` を呼ぶ (API の例の `TodoListPage`)
  - invalidate されたエントリは、1秒以内でも、次に表示するときに throw せずに再取得し、suspend する。再取得を始めた時点で invalidate された状態は消えるので、再取得に失敗すれば次の描画でまた throw する
  - 境界をリセットするだけでも、1秒を過ぎていれば再取得する。invalidate するのは、1秒を待たずにすぐ再取得するため。テストで Retry をすぐに押しても通る
  - TanStack Router の `router.invalidate()` もエラーになった match を pending に戻してリトライする
  - `client.invalidate()` は、表示中のエントリもすべて再取得する。重い画面では `client.invalidate(todoQueries.list)` のように範囲を絞る
- TanStack Query の Suspense では、境界をリセットするまで `retryOnMount` が false になる。表示中のクエリだけを再取得する既定の `invalidateQueries` では、失敗したクエリを再取得しない。そのため、`QueryErrorResetBoundary` という専用の仕組みでリトライする
  - リセットしないまま別の画面から戻ると、キャッシュに残ったエラーをすぐに throw する。TanStack Router のドキュメントは、これを避けるため、エラー画面を表示した時点で effect から `reset()` を呼ぶよう勧めている

### ミューテーション

- ミューテーションは `defineMutation` で1つずつ定義する (TanStack の `mutationOptions` に当たる)
  - クエリの名前空間とは結びつけない。ミューテーションとクエリは、`invalidates` か `updates` で名指ししたときだけつながる
  - 名前は持たない。ミューテーションはキャッシュに入らないので、区別のための名前が要らない
- `defineMutation` とクエリの各定義は、`fn` だけなら関数を直接受け取る。`{ fn }` と同じ意味になる
  - 既定ですべてを invalidate するので、オプションのないミューテーションはよくある。`fn` だけのために `{ fn: ... }` と包むのは冗長
  - 関数かオブジェクトかで見分けられるので、型の推論は崩れない
- `input` のないミューテーションは呼び出しのオブジェクトを省略できる。例: `clearCompleted()`、`clearCompleted({ optimistic })`、`client.mutate(clearCompletedTodos)`
  - `input` のないクエリのエントリを `labelQueries.list()` と引数なしで作るのと揃える
  - 省略できるのは、`input` の型が `undefined` を受け付けるときだけ。`fn` が引数を持たないときと、省略できる引数を持つときが当たる。`input` が必須のミューテーションを `add()` と呼ぶと、型エラーになる
  - `action` を渡した `useActionState` の dispatch に `undefined` を渡すと、Action は `undefined` を受け取る。ライブラリはこれをオプションなしとして扱う。React の型ではこの dispatch の引数は省けない
  - fate は、Action や transition の中では `input` がなくても `increment({})` と書かせる。fate の Action がオプションのオブジェクトを受け取る形で決まっているため。この設計は `undefined` をオプションなしとして扱うので、空のオブジェクトは要らない
- 成功した後のキャッシュの扱いは、定義の `updates`、`invalidates`、`awaits` で決める。エントリごとに、次の順で決まる
  | オプション | 決めること | 書かないとき |
  | --- | --- | --- |
  | `updates` | レスポンスで書き換えるエントリと、消すエントリ | 何も書き換えず、何も消さない |
  | `invalidates` | invalidate するエントリ | すべて (定義に `staleTime: Infinity` を書いたものを除く) |
  | `awaits` | 再取得を待つエントリ | 始めた再取得すべて |
  - `updates` で書き換えたエントリと消したエントリは invalidate しない。invalidate しないエントリは再取得しないので、待つこともない
  - `optimistic` の `set` が指すエントリは、`updates` が書き換えたものと消したものを除いて、`invalidates` や `awaits` の範囲から外れていても invalidate し、始めた再取得を待つ (楽観的更新の節)
  - ライブラリはアプリが自分で `useOptimistic` に入れた値を受け取らないので、そのエントリはこの扱いにならない。`invalidates` や `awaits` で範囲を狭めるときは、予測したエントリを範囲に入れる。入れないと、ミューテーションが終わった時点で予測前の値に戻る
- 成功した後は既定ですべてのエントリを invalidate する ([TkDodo #25] の勧め)。再取得するのは表示中か取得中のエントリだけで、ほかは stale にする (取得の節)
  - 範囲を細かく決めると、書き忘れたときに古いデータが残り、気づきにくい。機能が増えると、「別のデータも再取得が要った」と後から分かり、すべてのミューテーションを見直すことになる。すべてを既定にすれば、書き忘れても余分に取得するだけで表示は正しい
  - React Router は action の後にすべての loader を呼び直し、Solid Router は action の後に表示中の query をすべて再取得する。どちらも既定ですべてを対象にする
  - `invalidates` は、範囲を狭めるために使う。`input` の値でエントリは選べない (スコープの節)
  - 表示中の無限スクロールのクエリは、invalidate されると全ページを順に再取得する。関係のないミューテーションの後でも、読んだページの数だけ再取得する。ページを多く読む一覧ではミューテーションの `invalidates` で範囲を狭めるか、`awaits` で待つ範囲から外す
  - 表示しているデータをサーバーで消すミューテーションでは、`updates` の `remove` でそのエントリを消す (API の例の `removeTodo`、キャッシュを消す操作の節)。消さないと、既定の invalidate でそのエントリを再取得して失敗する。`awaits` で待たないようにしても、再取得と失敗は起きる
- 定義に `staleTime: Infinity` を書いたクエリのエントリは、既定の invalidate (すべて) から外れる。ただし、受け取ったまま一度も読まれないエントリは外れない (SSR の節)。`invalidates` で名指ししたとき、`optimistic` の `set` が指したとき、アプリが `client.invalidate()` を呼んだときは再取得する
  - ラベルの一覧のように、普段は変わらないが、変えることもあるデータのため。データが変わらないことはデータの性質なので、データの側、つまり定義に1回書けばよい。`invalidates` だけで外そうとすると、すべてのミューテーションでそれ以外を列挙することになり、すべてを既定にした意味がなくなる
  - 既定の invalidate から外す手段は、定義の `staleTime: Infinity` だけ。そのため、重く、よく変わるクエリを、ミューテーションの後だけ再取得しないことは書けない。`staleTime: Infinity` にすると、表示したときやタブに戻ったときにも再取得しなくなるため。今はミューテーションの `invalidates` で範囲を狭める。再取得を待たないだけなら `awaits` で書ける
  - 定義の `staleTime: Infinity` は TanStack のドキュメントの `Infinity` の説明と同じ意味になる。説明には「never trigger a refetch until the Query is invalidated manually」とある。アプリが書いていない既定の invalidate は manual ではないので効かない。[TkDodo #25] は `Infinity` のクエリを自動の invalidate から外す工夫を紹介している。この設計はその工夫を既定にする
  - 外すかどうかは定義に書いた値だけで決める。画面ごとに上書きした `staleTime: Infinity` は「この画面では表示中に再取得しない」という画面の都合で、保存したら更新されてほしい。クライアント全体を `Infinity` にした場合も外さない。外すと、ミューテーションの後に何も更新されなくなるため。定義はエントリごとに1つに決まるので、表示中のコンポーネントの `staleTime` から判断する計算 ([TkDodo #25]) も要らない
  - TanStack の `staleTime: "static"` は持たない。`"static"` は、名指しで invalidate しても再取得しない。TanStack は invalidate に「すべて」と「名指し」の区別がないので、`Infinity` と `"static"` の2段階にしている。この設計は既定の invalidate とアプリが呼ぶ invalidate を区別できるので、`Infinity` で足りる
- `updates` は、ミューテーションの結果でキャッシュを書き換えるオプションで、書かなくてもよい。`set` はレスポンスを書き、`remove` はサーバーで消したデータのエントリを消す。書いたエントリと消したエントリは invalidate から外れる。データを新しくする基本は invalidate にする。並び替えた一覧などを直接更新すると、サーバーの処理をブラウザで再現することになるため ([TkDodo #12])
  - `updates` は同期的な関数にする。`await` の後で `set` や `remove` を呼ぶと、invalidate から外すエントリを決めた後になるため
  - 似た仕組みには urql Graphcache の `updates`、Apollo の `update`、SWR の `populateCache` がある。TanStack では `onSuccess` で `setQueryData` や `removeQueries` を呼ぶ
- 定義に書く宣言は、`invalidates`、`updates`、`awaits` のように三人称の形にする。呼び出す命令は、`client.invalidate` や `client.set` のように命令形にする。RTK Query の `invalidatesTags` と `invalidateTags` も同じように使い分けている
- ミューテーションは次の順に進む。楽観的な値の扱いは楽観的更新の節に書く
  1. 呼び出しに `optimistic` があれば、対象のエントリを表示している `useQuery` に updater を配る。クライアントは updater をエントリごとに持つ
  2. `fn` を実行する
  3. `fn` が失敗したら、updater を捨てて終わる。値で返す場合もエスカレートの場合も同じ
  4. `fn` が成功したら、キャッシュを次の順に変える
     1. `updates` でキャッシュのデータを書き換え、エントリを消す。書いたエントリと消したエントリの updater は捨てる
     2. invalidate する。範囲は上のとおりで、`optimistic` の `set` が指すエントリは、`updates` が書いたものと消したものを除いて範囲の外でも含める。表示中か取得中のエントリは再取得を始める。それ以外は stale にするだけで、その updater は捨てる
  5. 再取得が終わるのを待つ。待つのは `awaits` の範囲と `optimistic` の `set` が指すエントリの再取得で、`awaits` を書かなければすべてを待つ。待たない再取得はそのまま続く。エントリの再取得が終わったら、成功しても失敗しても、そのエントリの updater を捨てる
  6. ここでミューテーションが終わる。呼び出しの promise が `MutationResult` で解決し、呼び出し側の transition や `useActionState` の `isPending` が false になる
  - 呼び出した後に `client.clear()` した場合、ミューテーションはその時点から先、キャッシュに何もしない (キャッシュを消す操作の節)
- 既定では始めた再取得がすべて終わってからミューテーションを終える。Solid Router 2 と React Router の action も同じ。TanStack の既定は待たないが、TanStack のドキュメントの「[Via the UI]」の方法は、invalidate の promise を返して再取得まで待つ
  - `isPending` が false になった時点で、画面は新しいデータになっている。`await` の後のキャッシュも新しい
  - 再取得の前に終えると、再取得の結果は `isPending` が false になった後で画面に出る。楽観的な値を使ったエントリでは、それまで楽観的な値を当てる前の値に戻る
  - 待つのは、表示中か取得中のエントリの再取得だけ。表示していないエントリは stale にするだけなので待たない
  - その代わり、`isPending` は再取得の分だけ長く続く。`useActionState` の順番待ちの列では、各 Action が `fn` と再取得の時間を占める。`updates` で書いたエントリと消したエントリは再取得しないので、その分は待たない
  - ミューテーションの実行中に始めた画面の移動も、ミューテーションが終わるまで画面に出ない。React が実行中の transition をまとめて扱うため (キャッシュの変更の届け方の節)
- `awaits` を書くと、その範囲と `optimistic` の `set` が指すエントリの再取得だけを待つ。範囲の外の再取得は続き、結果はミューテーションが終わった後に画面に出る。`awaits: []` なら、待つのは `optimistic` の `set` が指すエントリだけになる
  - 遅い再取得を1つ待つだけで、画面全体の更新が遅れる (キャッシュの変更の届け方の節)。例: 無限スクロールの一覧を表示している画面では、関係のないミューテーションでも、読んだページの数だけ再取得を待つ。すべてを invalidate し、大事な再取得だけを待つ例は [TkDodo #25] にもある
  - 詳細の画面から一覧へ移る場合 ([TkDodo #25]) は、既定では表示中の詳細の再取得を待ってから移る。`awaits: [todoQueries.list]` と書けば、表示していない一覧は stale にするだけなので、`fn` が終わった時点で移る
  - `awaits` は定義にだけ書き、呼び出しごとには書かない。待つのは表示中か取得中のエントリだけなので、同じ `awaits` でも、呼ぶ画面によって待つものが変わるため。例: 上の `awaits: [todoQueries.list]` は一覧の画面で呼ぶと一覧の再取得を待つ
  - `isPending` が false になった時点で新しいのは、待った範囲のデータだけになる
  - `awaits` は待つかどうかだけを決め、invalidate する範囲は変えない。`invalidates` の範囲の外のスコープを書いても、invalidate も待つこともしない。定義に `staleTime: Infinity` を書いたエントリも、`awaits` に書いただけでは再取得しない。invalidate する範囲を `invalidates` だけで読めるようにするため
  - [TkDodo #25] が `meta` に書く `awaits` と同じ名前にする
  - TanStack では `MutationCache` の `onSuccess` と `meta` で書く ([TkDodo #25])。すべてを invalidate した後、待つクエリを `cancelRefetch: false` を付けた `invalidateQueries` に渡し、実行中の再取得の promise を受け取る。`cancelRefetch: false` がないと、実行中の再取得を中断して取り直す。楽観的な値を出したクエリを待つ規則もないので、アプリがそのクエリを `meta` の `awaits` に書く
  - 待たない印を定義に付ける手段は持たない。そのため、遅いクエリをどのミューテーションでも待たないようにするには、ミューテーションごとに `awaits` を書く
- 再取得に失敗しても、ミューテーションは成功のまま。再取得の失敗は `queries.onError` に届く。待たなかった再取得も同じ
- `useMutation` は `{ mutate, action }` を返す。`mutate` は呼び出しのオブジェクトを受け取り、`MutationResult` の promise を返す。`action` は、`useActionState` に渡す形の関数にする。TanStack の `useMutation` が返す `isPending`、`data`、`error`、`reset` は持たない
  - TanStack の `mutateAsync` に当たるものは持たない。`mutate` は promise を返し、失敗しても reject しない。reject するのは、エスカレートのときだけ。そのため、`await` する関数としない関数を分ける必要がない
  - 処理中かどうかはReact の `useTransition` と `useActionState` が返す `isPending` で知る。同じ状態をライブラリでも持つと、2つの値が食い違うことがある
  - 結果は呼び出しの戻り値の `MutationResult` で受け取る。画面に残したい場合は、アプリの state に入れるか、`useActionState` の state を使う (API の例の `AddTodoForm`)。`error` の state がなくて書けない場面はない
  - フックが内部で持つ状態は、エスカレートのためのエラーだけにする。仕組みはミューテーションのエラーの節に書く
- 呼び方は場面で使い分ける
  - 完了の切り替えのように、連続して操作できるようにしたい場面では、`mutate` を `useTransition` の中で直接呼ぶ (API の例の `ToggleTodoButton`)。`optimistic` は呼んだ瞬間に反映される
  - 送信中は送信できないフォームのように、1回ずつ確定させればよい場面では、`useMutation` の `action` を `useActionState` に渡す (API の例の `AddTodoForm`)
    - `action` は `FormData` を受け取らない。`FormData` から `input` を作ってから dispatch を呼ぶ
    - `useActionState` は順番待ちの間 Action を呼ばない。そのため、Action の引数で渡した `optimistic` は順番が来るまで反映されない。連続して操作させる場面には使わない
    - [uhyo「Async React時代の宣言的UI 3」]は `useActionState` の順番待ちを連続した操作に使う。その例では楽観的な値を `useOptimistic` で dispatch と同時に出している。この設計でも同じ書き方ができる。既定ではミューテーションが再取得をすべて待つので、アプリが持つ `useOptimistic` の値も、新しいデータと同じ描画で消える。範囲を狭めるときは、予測したエントリを `invalidates` と `awaits` の範囲に入れる
    - `useActionState` の state を消すときは、dispatch に `"reset"` を渡す。`action` はミューテーションを送らずに `null` を返す。形は fate と同じにする。例: `startTransition(() => { add("reset"); })`
      - `useActionState` の state は Action を通してしか変えられない。そのため、消す手段を `action` に置く
      - TanStack の `reset` は`useMutation` が持つ state を消す。この設計ではミューテーションの結果を `useActionState` の state に持つ。そのため、`useMutation` は `reset` を返さない
  - フォームライブラリなどの async な送信処理では、`await add({ input: values })` のように `mutate` を直接呼ぶ (API の例の Formisch)
- カートのように順番が大事なミューテーションは、ライブラリの機能にせず、`fn` を `p-limit(1)` などで包んで書く。この書き方はドキュメントのレシピにする
  - ライブラリは順番を待っているミューテーションを読む手段を持たない。画面に示すには、アプリが呼ぶときに自分の state に記録し、終わったら消す。TanStack は同じ `scope` のミューテーションを順番に実行し、待っているものも `useMutationState` で読める

### 楽観的更新

- 楽観的な値は画面にだけ出し、キャッシュには書かない。ミューテーションでキャッシュが変わるのは、サーバーから届いた値 (再取得の結果と、`updates` で書いたレスポンス) だけにする。そのため、最後に画面に出るのはいつもサーバーの値になり、`client.get()` も楽観的な値を含まない
  - 楽観的な値は、ミューテーションが終わるまで `useQuery` の中の `useOptimistic` で持つ。値を重ねること、元のデータが変わったときに当て直すこと、消すことは React が行う。ミューテーションは楽観的な値を出したエントリの再取得が終わるまで続くので (ミューテーションの流れの 5)、楽観的な値も呼び出し側の `isPending` と同じく再取得が終わるまで出る
  - `useOptimistic` は、元のデータが同じ Action の中で新しくなる形を前提にしている。この設計はキャッシュの変更を transition の中で届ける (キャッシュの変更の届け方の節)。そのため、楽観的な値が消えるのと新しいデータが入るのは、同じ描画で起きる
  - ロールバックの処理は持たない。失敗しても、Action が終わると React が楽観的な値を消す。ほかの Action が実行中なら、すべて終わるまで残る。スナップショットも取らない
  - [TkDodo #29] が挙げる、実行中の再取得による上書きと、別のミューテーションの再取得による巻き戻しは起きない。再取得の結果は実行中の Action がすべて終わるまで画面に出ず、楽観的な値もそれまで残る。`cancelQueries` や `isMutating() === 1` の工夫も要らない
  - 楽観的な値を画面にだけ出し、最後にサーバーの値を出す点は、TanStack の「[Via the UI]」や React Router の `fetcher.formData` と同じ
  - fate は楽観的な値をキャッシュの中に持ち、元のデータが変わるたびに当て直す。成功したら、ミューテーションのレスポンスで値を確定させ、楽観的な値を捨てる。fate はキャッシュを正規化しているので、レスポンスのレコードを書けば、それを使う画面すべてに届く。この設計はキャッシュを正規化しないので、レスポンスをどのエントリに書くかをライブラリは判断できない。そのため、再取得で確かめる。レスポンスを書くのは、アプリが `updates` を書いたときだけ
- `optimistic` の `set` が指すエントリは、`updates` が書いたものと消したものを除いて必ず invalidate し、始めた再取得を待つ。`invalidates` や `awaits` の範囲から外れていても、定義に `staleTime: Infinity` を書いていても同じ (ミューテーションの流れの 4 と 5)
  - invalidate しないと、何も失敗していないのに、ミューテーションが終わった時点で楽観的な値を当てる前の値に戻るため
  - 待たないと、ミューテーションが終わった時点で楽観的な値を当てる前の値に一度戻り、再取得の結果が届くとまた変わるため
- 再取得に失敗したエントリは、ミューテーションが終わると、楽観的な値を当てる前の値に戻る。サーバーでは変更が済んでいても、キャッシュのデータは変わっていないため。失敗は `queries.onError` に届き、次に再取得したときにサーバーの値になる
  - 作成したものは一覧から消えるので、利用者が同じものをもう一度送ることがある。避けたいミューテーションでは `updates` でレスポンスを書く
- `optimistic` の `set` は対象のエントリを表示している `useQuery` に updater を配る。`useQueries` の要素も含む。定義を渡すと、表示中のその定義のエントリすべてに配る。値を渡した場合は、その値を返す updater として扱う
  - 表示していないエントリには配らない。楽観的な値を持つ `useQuery` がなく、画面にも出ないため。invalidate されているので、次に表示したときに再取得する。`fn` が成功した後に表示したときは、再取得が届くまで楽観的な値を当てる前の値を出す
  - 配られた `useQuery` は自分で始めた transition の中で updater を `useOptimistic` に入れ、ミューテーションが終わるまでその transition を続ける。`useOptimistic` の値は transition の中でしか保てないため。呼び出し側が transition の外にいても動く。例: Formisch の送信処理からの `await add(...)`
- クライアントは updater をエントリごとに持ち、ミューテーションの実行中に表示した `useQuery` に当てる。例: 途中で開いたモーダル。`fn` が成功したら、ミューテーションの流れの 4 と 5 の時点で捨て、その後に表示した `useQuery` には当てない。updater を当てた値は持たない
  - `updates` が書いたエントリは書いた時点で捨てる。書いた値に変更が入っているので、当てると二重に入る
  - `updates` が消したエントリは消した時点で捨てる。再取得しないので、当て続けると、途中で表示した `useQuery` が、ミューテーションが終わった時点で楽観的な値を当てる前の値に戻る
  - ミューテーションが再取得しないエントリ (stale にするだけのエントリ) は、invalidate した時点で捨てる。当て続けると、途中で表示した `useQuery` が、ミューテーションが終わった時点で楽観的な値を当てる前の値に戻る
  - 再取得するエントリは、再取得が終わった時点で、成功しても失敗しても捨てる。成功した再取得の結果には変更が入っているので、当てると二重に入る
  - 捨てた後も、すでに配った `useQuery` の楽観的な値は、ミューテーションが終わるまで残る
- `optimistic` は fate と同じく呼び出し側に置く。何を予測するかは画面ごとに変わるため
  - `optimistic` を受け取るのは、`useMutation` の `mutate` と `action` だけ。`client.mutate()` は受け取らない。楽観的な値は画面のコンポーネントから `useMutation` で呼ぶときに出す (API の例の `ToggleTodoButton`、`AddTodoForm`)。テストのような画面のない場所で受け取っても、楽観的な値を出す先がない
  - updater は同期的で副作用のない関数にする。React は楽観的な値を持っている間、描画のたびに updater を当て直す。開発中の StrictMode では2回呼ぶ
  - updater が受け取る `old` は、そのエントリのデータに、先に始まったミューテーションの updater を重ねた値になる。React の `useOptimistic` がミューテーションを始めた順に updater を当てる
  - 絞り込んだ一覧に新しく入るようになった項目は、足さずに再取得に任せる。正しい位置に入れるには、サーバーの並び順をブラウザで再現することになるため ([TkDodo #29])。例: API の例の `ToggleTodoButton` は完了済みの一覧から外すだけで、完了にした todo を足さない
  - 作成直後の詳細ページのように、データのないエントリに楽観的に最初の値を入れる用途は持たない。作成前は id が決まらないので、対象のエントリも決まらない。データのないエントリは suspend しているので、updater を配る先にもならない。`addTodo` のような作成のミューテーションのレスポンスを待ち、`updates` で入れる
- 押した場所で未確定を示すだけなら、`useTransition` の `isPending` で足りる
- 押した場所と別の場所で示すときは、`useQuery` が返す `confirmed` と比べる。`confirmed` には、元のデータが入る (API の例の `TodoList`)
  - React のドキュメント (`useOptimistic` の「[I don't know if my optimistic update is pending]」) は、`useOptimistic` に渡した値と楽観的な値を、`optimistic !== value` で比べる方法を挙げている。この設計では、`useOptimistic` に渡す値が元のデータで、`useQuery` はそれを `confirmed` として返す
  - 比べる単位は、アプリが選ぶ。例: エントリは `todo !== confirmed`、項目は `new Set(confirmed).has(todo)`、プロパティは `todo.done !== confirmed.done`。API の例では TanStack の「[Via the UI]」の例と同じく、`opacity: 0.5` で半透明にする
  - 楽観的な値がなければ、`data` と `confirmed` は同じオブジェクトになる。`confirmed` と `data` は同じ描画の値なので、未確定の印は楽観的な値と同じ描画で消える
  - `confirmed` には、その描画で `useQuery` が使っているキャッシュのデータが入る。キャッシュには楽観的な値を書かないので、`confirmed` は楽観的な値を含まない。`client.get()` はキャッシュの最新のデータを返すので、Action の実行中は `confirmed` と違うことがある (キャッシュの変更の届け方の節)
  - そのエントリにサーバーの値が届いた後に表示した `useQuery` では、ミューテーションの変更は届いた値に入っているので、`confirmed` にも入る。そのため、前から表示しているコンポーネントでは未確定の印が付き、新しく表示したものでは付かない。実行中の Action がすべて終わると揃う (キャッシュの変更の届け方の節)
  - `data` と比べるのは、同じ `useQuery` が返した `confirmed` だけにする。一覧と詳細は別のエントリで、データを別々に持つ。そのため、一覧の todo を詳細の `confirmed` と比べると、確定していても未確定に見えることがある
  - 項目単位の比較は、updater が変えないオブジェクトをそのまま返すことに頼る。`map`、`flatMap`、`filter`、スプレッドで書いた updater は、変えないオブジェクトをそのまま返す。ライブラリは楽観的な値に構造共有をかけず、updater が返したオブジェクトをそのまま `data` にする
  - TanStack は別のコンポーネントでは `useMutationState` でミューテーションの `variables` を読む。この設計はミューテーションの状態を読む hook を持たない
  - React のドキュメントと [uhyo「Async React時代の宣言的UI 3」]は、楽観的な値に `sending: true` や `pending: true` の目印を足す。この設計で目印を足すには、データの型にそのプロパティが要る。`confirmed` と比べれば、目印は要らない
- 追加した todo には仮の id `-1` を入れる。まだサーバーにない todo を、切り替えられないようにするため (API の例の `ToggleTodoButton`)。fate の `insert` の例も仮の id を使う
- fate の `insert` と、一覧から項目を外す `remove: { from, node }` に当たる専用の API は持たない。一覧はエントリに入った配列なので、定義を渡した `set` で足りる
  - fate で専用の API が要るのは、キャッシュを正規化するため。一覧は参照の配列で、どの一覧に足すかをキャッシュが判断できない
  - fate の `insert` が扱う仮の id の付け替えは要らない。仮の id の todo はキャッシュに入らず、ミューテーションは再取得を待ってから終わる。そのため、楽観的な値が消えるときには、本物の id を持つ再取得の結果に置き換わっている
  - まだ読み込んでいない一覧の扱いも要らない。updater を配る先は表示中の一覧だけ
  - 無限スクロールのクエリのデータ `{ pages, pageParams }` への追加や削除も、定義を渡した `set` で書く。updater は各ページの配列をたどるので、普通の一覧より長くなる。楽観的な値を出した一覧は、`invalidates` や `awaits` で範囲を狭めても全ページを再取得して待つ (ミューテーションの節)。避けたいときは `updates` でレスポンスを書く

### ミューテーションのエラー

- `toError` はミューテーションにだけ使う。fate のミューテーションのエラー分類を、アプリ側で決められるようにする
  - `toError` が値を返すと、その値は `MutationResult.error` に入る
  - `toError` が throw すると、ライブラリはエスカレートとして扱い、元のエラーのまま Error Boundary に届ける
  - `toError` を渡さない場合は、すべて値として返し、エスカレートしない
- `toError` は、クライアント全体の `mutations.toError` のほかに、ミューテーションの定義にも同じ名前で書ける。定義に書いたミューテーションでは、`mutations.toError` の代わりに、定義の `toError` を使う
  - 同じステータスでも、意味がミューテーションごとに違うことがある。例: ログインの 401 はセッション切れではなくパスワードの誤りなので、Error Boundary に回さず値で返す
  - TanStack の `throwOnError` も`defaultOptions.mutations` に書いた既定値をミューテーションごとに上書きできる
  - 両方を順に呼ぶことはしない。クライアント全体と同じに扱うエラーは、定義の中からクライアント全体の関数 `toAppError` を呼ぶ。どちらが値を決めたかがコードから読める
  - 定義に書いた `toError` の戻り値の型が、そのミューテーションの `MutationResult.error` の型になる。書かなければ `MutationError` になる。そのミューテーションでしか起きないエラーの種類を、`MutationError` に足さずに済む
  - エラーの型がミューテーションごとに決まる点は、Zod の `SafeParseResult` と同じ。Zod でも、エラーの型 `ZodError<T>` はスキーマごとに決まる
- エスカレートの仕組みは TanStack の `useMutation` の `throwOnError: true` と同じにする
  - `useMutation` はエラーを state に入れ、描画中に throw する。この方式は react-error-boundary の `showBoundary` と同じ。React は、イベントハンドラと、Action の外の async 関数で起きたエラーを、Error Boundary に届けない。state を経由すれば、どの呼び方でもエラーが届く
  - あわせて promise も元のエラーで reject する。解決しない promise は残さない
  - `client.mutate()` はフックではないので、reject するだけ
- `Register` のキーは `mutationError`、エラーの型は `MutationError`、結果の型は `MutationResult` とする
  - TanStack の `defaultError` はクエリとミューテーションの両方に効く型宣言なので、同じ名前にすると誤解を招く
  - `Register` は TanStack と同じくキーを平らに並べ、種類を名前で示す。TanStack の `Register` も `queryMeta` と `mutationMeta` のように名前で分ける。import して使う型も、置き場所がないので名前で示す
  - 登録しない場合は `Error` とし、`mutations.toError` は省略できる。既定の変換は `error instanceof Error ? error : new Error(Object(error) === error ? undefined : String(error), { cause: error })`
    - `Error` でないオブジェクトはメッセージにせず、`cause` にだけ残す。null プロトタイプのオブジェクトなどでは `String()` が例外を投げ、既定の変換がエスカレートになるため。普通のオブジェクトでも、メッセージは `[object Object]` にしかならない
  - TanStack は throw された値をそのまま `Error` 型として扱う。この設計は実際に `Error` にして型と中身を一致させ、元の値は `cause` に残す
- 何を値で返し、何を throw するかは、アプリが決める。ライブラリは決めない。推奨は次のとおり
  - throw するのは、401 のように画面を続けられないものだけにする
  - それ以外は値で返す。想定外のエラーも値にし、元のエラーは `cause` に残す。Error Boundary に回すと、その範囲の画面とフォームの入力が失われるため
  - 401 は ky の `afterResponse` などの通信層で扱うのを基本にする。通信層で扱えずに届いた 401 は、`toError` が throw して Error Boundary に回す
  - `MutationError` の種類は原因ではなく画面での扱い方で分ける。API の例の `AppError` は `validation`、`conflict`、`unexpected` の3つに分けている。特定のミューテーションでしか起きないエラーは、そのミューテーションの定義の `toError` で返す

### アプリが渡した関数の例外

- クエリの `fn`、ミューテーションの `fn`、`toError` が throw したときは、クエリのエラーの節とミューテーションのエラーの節のとおりに扱う
- ほかにアプリが渡した関数が throw した場合は、アプリのバグとして扱う。既定の動きに戻し、エラーは `reportError` で報告する。React もError Boundary に届けられないエラーをこの方法で報告する。アプリにバグがあっても、キャッシュと `MutationResult` がサーバーの結果を表すようにするため
  | throw した関数 | 戻る既定の動き |
  | --- | --- |
  | `queries.onError` | 取得の失敗はキャッシュに入ったまま変わらない |
  | `client.invalidate` の `predicate` | `predicate` を渡さなかったときと同じく、そのエントリを範囲に含めて invalidate する。`client.invalidate()` の promise は reject しない |
  | `optimistic` | 楽観的な値を出さずにミューテーションを送る。updater がないので、対象のエントリを必ず invalidate する扱いもしない |
  | `optimistic` の updater | その updater を当てずに、ミューテーションを続ける |
  | `updates`、関数で書いた `invalidates` | ミューテーションは成功のまま、既定の invalidate (すべて) に戻す |
  | 関数で書いた `awaits` | ミューテーションは成功のまま、始めた再取得をすべて待つ |
  - `optimistic` の updater は描画の中で呼ばれるので、ライブラリが catch しないと Error Boundary に届く。React は描画のたびに updater を当て直すので、呼び出し側が待っていない場面でも throw することがある。同じ updater の報告は1回にする。描画のたびに報告すると、同じエラーが何度も届くため
- `reportError` のない実行環境では、React と同じく `process.emit("uncaughtException", error)` で報告する。Node がこれに当たる。`queries.onError` はサーバーの描画中にも呼ばれるので、アプリのバグでサーバーのプロセスを止めないため。報告は `uncaughtException` に listener を登録したアプリにだけ届く。`process` もない実行環境では、microtask の中でエラーを投げ直す

### 無限スクロールのクエリ

- 無限スクロールのクエリを持つ。作りは TanStack と同じく、普通のエントリに、ページを順に取る振る舞いを付ける ([TkDodo #26])
  - キャッシュ、invalidate、楽観的更新、構造共有は、普通のエントリと同じ仕組みを使う
- 定義を `infinite` で包む (API の例の `projectQueries.list`)。`initialPageParam` と `getNextPageParam` は`fn` と同じオブジェクトに書く。`infinite` は TanStack の `infiniteQueryOptions` に当たる
  - 包むのは、`getNextPageParam` が受け取る `lastPage` の型を、`fn` の戻り値から推論するため。`defineQueries` は複数の定義を1つのオブジェクトで受け取る。この形では、引数に型を書かない `fn` の戻り値の型を、TypeScript は同じ定義の `getNextPageParam` に渡せない。`infinite` は定義を1つだけ受け取るので、TypeScript は型を渡せる
  - 包むと、ページを順に取る処理を `infinite` に持たせられる。無限スクロールのクエリを使わないアプリのバンドルには、この処理が入らない (バンドルに入る処理の節)
  - 普通のクエリの定義には `fn` の戻り値の型を使うオプションがない。そのため包まない
  - `fn` は `getNextPageParam` より前に書く。逆の順では、`lastPage` の型が `unknown` になる。TanStack も ESLint の `infinite-query-property-order` で `queryFn` を `getNextPageParam` より前に書かせる
- データの形は `{ pages, pageParams }` にする。再取得するときは1ページ目から順に取り、各ページで `getNextPageParam` を計算し直す
  - ページごとに別のエントリにする方式は採らない。再取得するとページごとの位置がずれ、重複や抜けが起きるため
- `pageParam` はエントリを区別する材料に含めない。エントリは定義と `input` だけで決まる
- フックとクライアントのメソッドは、`useQuery`、`client.query`、`useQueries` を普通のクエリと共通にする。無限スクロールかどうかは定義が決め、戻り値の型はエントリの種類から決まる。普通のエントリには `fetchNextPage` と `hasNextPage` がない
  - TanStack では、種類は呼び出す関数で決まるため、`useInfiniteQuery` や `fetchInfiniteQuery` などを分けている。この設計ではエントリが種類を持つので分けなくてよい
- 次のページは `fetchNextPage()` で読み、ページ数はキャッシュが持つ。読む間は suspend せず、`startTransition` の中で `await` して `isPending` で示す (API の例の `Projects`)。`isFetchingNextPage` は持たない
  - ページ数をキャッシュが持つので、別の画面から戻ってもページ数が残る。検索語のような `input` を変えると、別のエントリとして1ページ目から始まる
  - 取得中に `fetchNextPage()` を呼ぶと、その取得が終わってから次のページを取る (取得の節の、取得を1つにする規則)。invalidate による再取得の途中なら、再取得したページの続きを取る。実行中の取得が次のページの取得なら、それを待つだけで、もう1ページは取らない
    - 再取得を中断して次のページだけを取ると、今あるページは invalidate される前のデータのまま残る。TanStack の `fetchNextPage` は既定で実行中の取得を中断する (`cancelRefetch: true`)
    - 次のページの取得中に呼んだときに待つだけにするのは、「もっと読む」を連打しても、押した回数だけページが増えないようにするため。TanStack で `cancelRefetch: false` を渡したときも、同じように待つ。TanStack のドキュメントは、取得中に呼ばないよう、アプリが `isFetching` で確かめることを勧めている。この設計はライブラリが待つので、アプリの確認は要らない
    - 待つ間も、`startTransition` の `isPending` は true のまま
  - 次のページの取得中に invalidate すると、中断して1ページ目から再取得し、続けて次のページを取る。`fetchNextPage()` の promise は、次のページが届いた時点で解決する
    - 再取得だけで終えると、「もっと読む」を押したのにページが増えない。再取得の途中に `fetchNextPage()` を呼んだ場合 (上の規則) と同じ結果にする
    - 再取得が失敗したら、次のページは取らずに終わる。`fetchNextPage()` の promise はその時点で解決する。失敗した再取得を繰り返さないため
  - `getNextPageParam` が `undefined` か `null` を返すと、次のページはないとみなす。TanStack と同じく、`hasNextPage` は false になり、`fetchNextPage()` は何も取得しない
  - 次のページの取得に失敗しても、すでにページがあるので Error Boundary には送らない。今のページを返し、`queries.onError` に知らせる
    - `fetchNextPage()` の promise も reject しない。`startTransition` に渡した関数が reject した promise を返すと、React が Error Boundary の fallback を表示するため。`client.invalidate()` が reject しないのも同じ理由 (取得の節)
- 前のページを読む `fetchPreviousPage` は持たない。そのため、途中のページから読み始めて、前後の両方へ読み進める一覧は書けない。TanStack の双方向の一覧に当たる
- 読むページ数に上限を付ける `maxPages` は持たない。TanStack のドキュメントは、上限が要る場面として、多くのページを読んだときのメモリと、何十ページもある一覧を順に再取得する時間を挙げている。今はミューテーションの `invalidates` で再取得の範囲を狭めるか、`awaits` で待つ範囲から外す (ミューテーションの節)

### ルーターとの連携

- ルーター専用の仕組みは持たない。エントリはただの値なので、どのルーターの loader からでも `client.query()` を呼べる。コンポーネントの `useQuery` は、loader が取得したエントリのキャッシュに当たる
  - loader で待つと、データが揃うまで前の画面を表示し続ける。待たないと、すぐに画面を移り、データがない部分は Suspense の fallback を出す。どちらの場合も、コンポーネントの書き方は変わらない
  - loader で取得してから1秒以内に表示すれば、コンポーネントはもう一度取得しない (Suspense 前提の節の1秒の規則)。取得から表示まで1秒以上空く場合は、SSR と同じく `staleTime` をアプリ側で伸ばす (オプションを書く場所の節の既定値)
  - ルーターの先読みはリンクにカーソルを乗せたときに loader を呼ぶ。先読みでも、データが要るかの判断はキャッシュの `staleTime` に任せ、ルーター側の先読みのキャッシュは切る。TanStack Router では TanStack Query と組み合わせるときと同じく、`defaultPreloadStaleTime: 0` にする。クエリの `staleTime` が 0 のままだと、先読みした後のクリックで、loader の `client.query()` がもう一度取得する

### SSR

- 主な対象はRSC を使わないストリーミング SSR にする。例: TanStack Start、React Router の framework mode
- フレームワークごとの連携は作らない。どのフレームワークでも、サーバーとブラウザのエントリポイントから同じ関数を呼ぶ (SSR の例)
  - `injectQueryData` と `receiveQueryData` を使える条件は、アプリがサーバーとブラウザのエントリポイントを書けることと、サーバーのエントリポイントで HTML のストリームを受け取れること。React Router と TanStack Start では、既定のエントリポイントに数行を足せば書ける
  - TanStack はコアの `dehydrate` と `hydrate` を、フレームワークごとの連携 (TanStack Router の `setupRouterSsrQueryIntegration` など) から使う。HTML への埋め込みとシリアライズをフレームワークに任せるためで、連携をフレームワークごとに作り、保守することになる
- サーバーではリクエストごとにクライアントを作り、ブラウザでは1つを使い続ける。モジュールに1つ作ると、サーバーでユーザー間のデータが混ざるため
  - サーバーのエントリポイントでリクエストごとに作り、ブラウザのエントリポイントで1つ作って `QueryProvider` に渡す。データを送る SSR では `injectQueryData` と `receiveQueryData` にも同じクライアントを渡すため。loader との共有やテストでもクライアントをそのまま渡す
  - `useState` で作る方式は使わない。Provider より上に Suspense の境界がないまま最初の描画が suspend すると、作り直されるため
- サーバーの `fn` が使うリクエストの情報は、ライブラリでは扱わない。サーバーのエントリポイントで AsyncLocalStorage に入れたリクエストを、アプリの `api` が読む (SSR の例)
  - サーバーの `fn` が API を呼ぶときは、ユーザーの Cookie を自分で付ける。Node の `fetch` は相対 URL を受け付けないので、基準にするページの URL も要る。どちらもリクエストからしか分からない
  - `fn` は定義に書くので、TanStack の `queryFn` のように、呼ぶ側でリクエストを参照するクロージャを渡せない。リクエストの情報を `input` に入れると、エントリを比べる文字列に入り、ブラウザで作る文字列と一致しなくなる
  - リクエストの情報を使うのは API を呼ぶところだけなので、`api` の中で扱う。`fn` はサーバーでもブラウザでも同じ `api` を呼び、どちらで動くかで書き分けない。ライブラリが `fn` に渡すと、すべての `fn` が渡された値を使う書き方になり、アプリはその型を `Register` で登録することになる
  - AsyncLocalStorage に入れた値は、`run` に渡した関数の中で始まった非同期の処理から読める。シェルを送った後に再開する Suspense の境界の描画も、その中に入る
  - loader で取得するときも `api` がリクエストを読むので、`run` は loader より前に呼ぶ。例: React Router では root の middleware で呼ぶ。TanStack Start は loader も描画も同じ AsyncLocalStorage の中で動かすので、`getRequest()` がどちらでも処理中のリクエストを返す
  - AsyncLocalStorage は Node、Deno、Bun にあり、Cloudflare Workers では互換フラグで使える。ブラウザでは使わない。ブラウザの `api` はページと同じオリジンに送るので、Cookie はブラウザが付ける
  - AsyncLocalStorage のない実行環境では、サーバーの `fn` からユーザーの Cookie を付けて API を呼べない。今はそのデータを読む部品をサーバーでは描画しない。部品を Suspense の境界で包み、サーバーでは throw させると、React はその部品をブラウザでだけ描画する ([Providing a fallback for server errors and client-only content])
  - サーバーのクライアントで `queries.gcTime` を有限にすると、エントリごとのタイマーが、作られたときの AsyncLocalStorage の値を保持する。そのため、レスポンスを返した後も、タイマーが動くまでリクエストがメモリに残る ([High memory consumption on server])。既定の `Infinity` ではタイマーを作らない (オプションを書く場所の節)
- サーバーで取得したデータは、ブラウザが hydrate する前にキャッシュへ入れる。入っていないと、ブラウザがもう一度取得し、取得が終わるまでそのデータを読む部分の hydrate が遅れる。その間も、サーバーが送った HTML は表示されたままになる
- ライブラリはサーバーで使う `injectQueryData` と、ブラウザで使う `receiveQueryData` を持つ。どちらもクライアントのメソッドにはしない (バンドルに入る処理の節)
  - `injectQueryData(client)` は HTML のストリームにつなぐ `TransformStream` を返す。この `TransformStream` がサーバーのキャッシュに入ったデータを `<script>` にして HTML に差し込む
  - `receiveQueryData(client)` は `hydrateRoot` の前に呼ぶ。それまでに届いたデータをキャッシュに入れ、後から届くデータも届いた時点で入れる
    - 同じエントリのデータがすでにあるときは、届いたデータの方が後に取得したものなら置き換え、そうでなければ届いたデータを捨てる。データは HTML と一緒に少しずつ届くので、その間にブラウザが取得し直したデータの方が新しいことがある。TanStack の `hydrate` も、届いたデータの方が新しいときだけ置き換える
      - データの時刻はサーバーで取得した時刻をサーバーの時計のまま使う。ブラウザの時計に合わせ直さない。TanStack の `hydrate` もサーバーの `dataUpdatedAt` をそのまま比べる
      - 置き換えたエントリの invalidate された状態は消える。`set` で書いたときと同じく、届いたデータを新しいデータとして扱う。TanStack の `hydrate` も invalidate されたかどうかをサーバーの状態で置き換える
    - データを置き換えたエントリを表示しているコンポーネントがなければ、届いた時点から `gcTime` を数え直す。数え直さないと、届いた直後にデータが消えることがある
- データはそれを読む HTML より先に届ける。React は HTML が届いた部分から hydrate し、そのときデータがなければ、ブラウザがもう一度取得するため
  - シェルを描画する間に取得したデータは、`</head>` の前に入れる。シェルの中のスクリプトが hydrate を始める前に、キャッシュに入る。`document` ではなく要素に描画する場合は、ストリームの先頭に入れる
  - 後から取得したデータは、React が次に HTML を書き出すときに、その先頭に入れる。Suspense の境界の中身と、それを表示する React のスクリプトより前になる
  - 差し込むのは、タグを閉じる `>` の直後で、`<script>` や `<style>` などの中身、`template`、`svg`、`math` の外にある位置だけにする。React の出力は要素の途中でもチャンクに分かれるため
  - レスポンスの送信が遅れると、1回の書き出しのチャンクが間を空けて `injectQueryData` に届き、書き出しの区切りを見誤ることがある。そのときは区切りとみなした場所の後で最初に来る、差し込める位置に入れる
  - フレームワークが自分のスクリプトを差し込んだ後のストリームにも、同じ規則で差し込む
  - 差し込んだ `<script>` は実行した後に自分を DOM から消す。React が描画していない要素を hydrate のときに残さないため
- loader で取得したものも、サーバーの描画中に `useQuery` が取得したものも、取得が終わった順に送る。Suspense 前提なので、loader を使わずコンポーネントで取得するのが普通の書き方のため
  - loader で取得したものを送るには、loader とサーバーのエントリポイントで同じクライアントを使う。リクエストごとのクライアントは、フレームワークがリクエストごとに値を渡す仕組みで受け渡す。例: React Router の middleware と `context`
- サーバーで失敗したエントリは送らない。ブラウザでもう一度取得する
  - データがあっても、そのあとの再取得が失敗したエントリは送らない。失敗したエントリと同じく、ブラウザでもう一度取得する
  - サーバーで invalidate した後に取得し直していないエントリも送らない。invalidate したデータは古いとみなすので (取得の節)、ブラウザで取得し直す。TanStack は invalidate の印を付けて送り、ブラウザで再取得させる
  - React は、サーバーの描画でエラーが起きた Suspense の境界を、ブラウザでもう一度描画する ([Providing a fallback for server errors and client-only content])。失敗を送ると、届いたのが失敗から1秒以内なら、ブラウザは再取得せずに throw する (Suspense 前提の節の1秒の規則)。届く速さで動きが変わる
  - クエリのエラーは元のまま扱う。送ると、サーバーのエラーの中身がブラウザに渡る
  - TanStack も既定では成功したクエリだけを送る (`defaultShouldDehydrateQuery`)。取得中に送ったクエリが後で失敗したときは、エラーの中身を伏せる (`shouldRedactErrors`)
- 送る値は既定では `JSON.stringify` で文字列にし、`<` などをエスケープして `<script>` に入れる。`Date` は文字列になり、`Map` と `Set` は中身が失われる
  - `-0` は `0` になる。`JSON.stringify` が `-0` を `0` と書くため
  - `<script>` の中では文字列を `JSON.parse` に渡して値に戻す。オブジェクトのリテラルとして実行すると、`__proto__` というキーがプロトタイプの指定になり、データから消えるため。`JSON.parse` を通せば、`__proto__` もほかのキーと同じく届く
  - JSON にできない値を送るときは、`injectQueryData` の `serialize` に、値を JavaScript の式の文字列にする関数を渡す。この関数が返す文字列は `<script>` にそのまま入るので、エスケープはこの関数が受け持つ。例: seroval の `serialize`、devalue の `uneval`。どちらもエスケープする
  - ブラウザで値に戻す関数は要らない。`<script>` で式を実行した結果がそのまま値になるため
  - フレームワークのシリアライザ (TanStack Start の seroval、React Router の turbo-stream) は使わない。フレームワークに依らずに送るため
- CSP を使うページでは `injectQueryData` の `nonce` にページの nonce を渡す。`injectQueryData` は差し込む `<script>` にその nonce を付ける
- 送るデータの目印はエントリを比べるのに使う文字列にする (スコープの節)。ブラウザはその文字列でキャッシュに入れておく。`useQuery(entry)` が同じ文字列を作った時点でキャッシュに当たるので、文字列から定義に戻す変換は要らない
  - 受け取ったまま一度も読まれないエントリは、受け取ってからクライアント全体の `gcTime` が過ぎると消す。受け取った時点では文字列しか分からず、定義の `gcTime` を使えないため。`useQuery` か `client.query()` が同じ文字列のエントリを作った後は、ほかのエントリと同じく定義の `gcTime` に従う
  - TanStack の `hydrate` も受け取ったクエリをクライアントの既定のオプションで作る。そのため、読まれなければクライアント全体の `gcTime` で消える
  - 受け取ったまま一度も読まれないエントリは、定義を渡した `get` の結果に入らない。`get` はエントリとデータの組を返すが、受け取ったエントリは文字列しか持たず、`input` が分からないのでエントリを作れないため
  - invalidate と、定義を渡した `set` は、範囲にかかわらず、受け取ったまま一度も読まれないエントリをすべて invalidate する
    - 文字列だけでは定義の `staleTime` が分からないので、`staleTime: Infinity` の定義を既定の invalidate から外せない。範囲は文字列から分かるが、範囲で分けても再取得はほとんど減らない。受け取ったエントリはふつう hydrate の間に読まれ、読まれる前に invalidate されるものは少ないため
    - `set` は受け取ったエントリに値を書かずに invalidate する。値を書くにはエントリが要るが、`input` が分からず作れないため
    - invalidate したエントリは、読まれたときに再取得する。再取得が増えることはあっても、古いデータを表示することはない
- クエリやミューテーションで投げた `redirect(...)` は、ほかのエラーと同じに扱い、ルーターの移動に変えない。投げ方も移動のさせ方もフレームワークごとに違うため。移動させたいときは、loader で `client.query()` を await する。`client.query()` は `fn` が投げた値で reject するので、loader が投げたことになり、ルーターが移動させる
  - TanStack の連携はクエリとミューテーションで投げた `redirect(...)` をルーターの移動に変える (`handleRedirects`)
- サーバーからの再取得の指示と RSC には対応しない
  - サーバーからの再取得の指示の例は Solid Router の single-flight mutation。サーバーはミューテーションのレスポンスに、再取得したデータを入れて返す。再取得の往復を1回省ける。今は書けないので、往復を省きたいエントリは `updates` でレスポンスをキャッシュに書く
  - ミューテーションの `fn` からサーバー関数や action を呼ぶことは、今のままでできる。再取得の範囲は既定ではすべてで、ミューテーションの定義の `invalidates` で狭める
  - RSC のサーバーコンポーネントでは `useQuery` を使えず、サーバーコンポーネントで取得したデータをキャッシュに入れることもできない。今はキャッシュに入れたいデータをクライアントコンポーネントで取得する

### バンドルに入る処理

- 機能の処理は、その機能を使うときに import するものが持つ。クライアントと `useQuery` はエントリや定義が持つ処理を呼ぶだけで、その処理を import しない。そのため、使わない機能の処理はアプリのバンドルに入らない
  | 機能 | 処理 | 持つもの |
  | --- | --- | --- |
  | 無限スクロール | ページを順に取る、全ページを順に再取得する、`fetchNextPage` で次のページを取る | `infinite` |
  | ミューテーション | ミューテーションの流れの 1〜6 | `defineMutation` が作る定義 |
  | SSR | サーバーのデータを HTML に差し込む、届いたデータをキャッシュに入れる | `injectQueryData` と `receiveQueryData` |
  - `client.mutate` と `useMutation` は定義の処理を呼ぶだけにする。`clear()` の前に始まったミューテーションがキャッシュを変えない規則 (キャッシュを消す操作の節) は、定義の処理が守る。クライアントは `clear()` を呼んだ回数を数え、定義の処理は始めたときの回数と比べる
  - 楽観的な値を受け取る処理はミューテーションを使わない画面にも入る。ミューテーションを後から読み込んでも、前から表示している `useQuery` に updater を配るため。`useQuery` は updater を `useOptimistic` で受け取り、クライアントは updater をエントリごとに持つ (楽観的更新の節)
  - 後から足す機能のうち、専用の import を伴うもの (定義の種類、定義、フック) も同じ形にする。オプションで足す機能の処理はクライアントか `useQuery` が持つ
  - TanStack は、`Query` がページを順に取る処理 (`infiniteQueryBehavior`) を直接 import する。`new QueryClient()` はミューテーションのキャッシュも作る。そのため、無限スクロールもミューテーションも使わない画面にも、これらの処理が入る
- `defineQueries`、`infinite`、`defineMutation` は定義の値を返すだけにし、キャッシュにもクライアントにも触れない。関数の宣言には `#__NO_SIDE_EFFECTS__` の注釈を付ける
  - アプリのモジュールにはその画面で使わない定義も残る。例: `todoQueries` だけを使う画面が`addTodo` も定義したモジュールを import する。注釈を読むバンドラは戻り値を使わない `defineMutation(...)` などの呼び出しを消す。注釈がなければ、関数の中身に副作用がないと確かめられたときだけ消す。引数のプロパティを読む (スプレッドを含む) だけでも確かめられない。読んだプロパティが getter なら、何をするか分からないため。呼び出しが残ると、ミューテーションの処理も残る
  - 消える単位は名前空間とミューテーションの定義になる。名前空間の定義を1つでも使えば、同じ名前空間の定義はすべて入る。例: `todoQueries` に `infinite` の定義があれば、`todoQueries.detail` だけを使う画面にも、ページを順に取る処理が入る
  - 使わない定義を消しても動きは変わらない。定義を名前で探す仕組みを持たないため。SSR でも、送るデータの目印から定義に戻す変換は要らない (SSR の節)
- ライブラリのモジュールは読み込んだだけでは何もしない。1つのファイルにまとめて配ると、副作用のあるトップレベルの処理はバンドラが消せず、使わない画面にも残るため。例: フォーカスや再接続の監視は、モジュールを読み込んだ時点では始めない
  - 副作用がなくても、副作用がないとバンドラが確かめられない値は残る。トップレベルで関数を呼んで作る値には `/* @__PURE__ */` を付ける。例: `Object.freeze({ ... })`、`[...].map(...)`
- アプリがクライアントに対して行う操作は、すべてメソッドにする。[TanStack PR #12722] は操作を `query(client, options)` のような関数にし、使う操作だけを import させる
  - 関数にして初めてバンドルから外せる処理は少ない。[TanStack PR #12722] で外れる処理の多くは、この設計にない。例: `resetQueries`、`cancelQueries`、ミューテーションの `scope`。無限スクロールとミューテーションの処理は、メソッドのままでも上の形で外せる
  - 残る操作はたいていのアプリで使うか、処理が小さい。`query` と `mutate` は自分では処理を持たない。`query` は `useQuery` が使う取得の処理を、`mutate` は定義の処理を呼ぶ。`set` は `fn` の中の push で、`invalidate` は Error Boundary からのリトライで、`remove` は削除で、`clear` はログアウトで使う。`get` はキャッシュのデータを返すだけ
  - 関数にすると名前がぶつかる。`updates` は引数で `set` と `remove` を、`optimistic` は `set` を受け取り、`useMutation` は `mutate` を返す。避けるには `setQueryData` のような長い名前が要る
  - `injectQueryData` と `receiveQueryData` は上の表の SSR の機能を import するものなので、メソッドにせず関数にする。SSR を使わないアプリのバンドルに入れないため
- オプションは値をそのまま書き、import した関数では包まない。一部のオプションだけを包むと、どれを包むかを覚えることになる
  - [TanStack PR #12722] は `select`、`placeholderData`、`refetchInterval` を import した関数で包み、`staleTime` などはそのまま書く
  - `infinite` が包むのはオプションではなく定義で、クエリの種類を決める。無限スクロールのクエリは包む、という1つの規則で済む

[fate]: https://fate.technology/
[Solid Router の `query`]: https://docs.solidjs.com/reference/solid-router/data#query
[TodoMVC の仕様]: https://github.com/tastejs/todomvc/blob/master/app-spec.md#clear-completed-button
[TodoMVC の仕様の Item]: https://github.com/tastejs/todomvc/blob/master/app-spec.md#item
[TanStack v6 のロードマップ]: https://github.com/TanStack/query/discussions/12669
[TanStack PR #12722]: https://github.com/TanStack/query/pull/12722 "feat: Treeshakable Query"
[Infinite Queries]: https://tanstack.com/query/latest/docs/framework/react/guides/infinite-queries
[Advanced Server Rendering]: https://tanstack.com/query/latest/docs/framework/react/guides/advanced-ssr
[Prefetching & Router Integration]: https://tanstack.com/query/latest/docs/framework/react/guides/prefetching
[Query Invalidation]: https://tanstack.com/query/latest/docs/framework/react/guides/query-invalidation
[Via the UI]: https://tanstack.com/query/latest/docs/framework/react/guides/optimistic-updates#via-the-ui
[Query Factories]: https://tkdodo.eu/blog/the-query-options-api#query-factories
[TkDodo #5]: https://tkdodo.eu/blog/testing-react-query "Testing React Query"
[TkDodo #8]: https://tkdodo.eu/blog/effective-react-query-keys "Effective React Query Keys"
[TkDodo #10]: https://tkdodo.eu/blog/react-query-as-a-state-manager "React Query as a State Manager"
[TkDodo #11]: https://tkdodo.eu/blog/react-query-error-handling "React Query Error Handling"
[TkDodo #12]: https://tkdodo.eu/blog/mastering-mutations-in-react-query "Mastering Mutations in React Query"
[TkDodo #13]: https://tkdodo.eu/blog/offline-react-query "Offline React Query"
[TkDodo #14]: https://tkdodo.eu/blog/react-query-and-forms "React Query and Forms"
[TkDodo #15]: https://tkdodo.eu/blog/react-query-fa-qs "React Query FAQs"
[TkDodo #17]: https://tkdodo.eu/blog/seeding-the-query-cache "Seeding the Query Cache"
[TkDodo #19]: https://tkdodo.eu/blog/type-safe-react-query "Type-safe React Query"
[TkDodo #25]: https://tkdodo.eu/blog/automatic-query-invalidation-after-mutations "Automatic Query Invalidation after Mutations"
[TkDodo #26]: https://tkdodo.eu/blog/how-infinite-queries-work "How Infinite Queries work"
[TkDodo #29]: https://tkdodo.eu/blog/concurrent-optimistic-updates-in-react-query "Concurrent Optimistic Updates in React Query"
[TkDodo #31]: https://tkdodo.eu/blog/creating-query-abstractions "Creating Query Abstractions"
[uhyo「Async React時代の宣言的UI」]: https://zenn.dev/uhyo/articles/async-react-debounce
[uhyo「Async React時代の宣言的UI 2」]: https://zenn.dev/uhyo/articles/async-react-debounce-2
[uhyo「Async React時代の宣言的UI 3」]: https://zenn.dev/uhyo/articles/async-react-action-queue
[React Labs (2025-04)]: https://react.dev/blog/2025/04/23/react-labs-view-transitions-activity-and-more
[React PR #38728]: https://github.com/react/react/pull/38728 "[React] Add experimental createStore and use(store)"
[renderToReadableStream]: https://react.dev/reference/react-dom/server/renderToReadableStream
[hydrateRoot]: https://react.dev/reference/react-dom/client/hydrateRoot
[hooks.init]: https://github.com/sindresorhus/ky#hooksinit
[hooks.beforeRequest]: https://github.com/sindresorhus/ky#hooksbeforerequest
[AsyncLocalStorage]: https://nodejs.org/api/async_context.html#class-asynclocalstorage
[Providing a fallback for server errors and client-only content]: https://react.dev/reference/react/Suspense#providing-a-fallback-for-server-errors-and-client-only-content
[How to implement a promise cache]: https://react.dev/reference/react/use#how-to-implement-a-promise-cache
[High memory consumption on server]: https://tanstack.com/query/latest/docs/framework/react/guides/ssr#high-memory-consumption-on-server
[I don't know if my optimistic update is pending]: https://react.dev/reference/react/useOptimistic#i-dont-know-if-my-optimistic-update-is-pending
[Return values and arguments to Hooks are immutable]: https://react.dev/reference/rules/components-and-hooks-must-be-pure#return-values-and-arguments-to-hooks-are-immutable
[incompatible-library]: https://react.dev/reference/eslint-plugin-react-hooks/lints/incompatible-library
[Compiling Libraries]: https://react.dev/reference/react-compiler/compiling-libraries
[React Compiler WG #10]: https://github.com/reactwg/react-compiler/discussions/10 "Library Compatibility"
[TanStack #9977]: https://github.com/TanStack/query/issues/9977 "Page/Component not re rendering with react compiler and query function"
