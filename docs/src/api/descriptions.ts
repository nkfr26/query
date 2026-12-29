import type { CallName, Tables } from "./tables.ts";

export interface Text {
  readonly en: string;
  readonly ja: string;
}

export interface CallText extends Text {
  readonly call: string;
}

type Rows<T> = { readonly [K in Extract<keyof T, string>]-?: Text };

const STALE_TIME = {
  en: "How long data stays fresh, in milliseconds",
  ja: "データを新しいとみなす時間（ミリ秒）",
};

const GC_TIME = {
  en: "How long the cache keeps an entry that no component shows, in milliseconds",
  ja: "どのコンポーネントも表示していないエントリをキャッシュに残す時間（ミリ秒）",
};

export const calls = {
  createQueryClient: {
    call: "createQueryClient(options?)",
    en: "Creates a client.",
    ja: "クライアントを作ります。",
  },
  QueryProvider: {
    call: "<QueryProvider client={client}>",
    en: "Gives the client to the components inside it. While it is mounted, stale entries on the screen refetch on focus and reconnect.",
    ja: "中のコンポーネントにクライアントを渡します。マウント中は、画面に戻ったときと再接続したときに、表示中の stale なエントリを再取得します。",
  },
  useQueryClient: {
    call: "useQueryClient()",
    en: "Returns the client. Throws outside a `QueryProvider`.",
    ja: "クライアントを返します。`QueryProvider` の外では throw します。",
  },
  "client.query": {
    call: "client.query(entry)",
    en: "Returns fresh data, or fetches.",
    ja: "新しいデータがあれば返し、なければ取得します。",
  },
  "client.get": {
    call: "client.get(entry)",
    en: "Reads the cache. For a definition, returns an array of `[entry, data]`.",
    ja: "キャッシュを読みます。定義を渡すと、`[entry, data]` の配列を返します。",
  },
  "client.set": {
    call: "client.set(entry, value)",
    en: "Writes the cache and ends the running fetch. `value` is data or an updater, `(old, { input }) => data`. An updater runs only for entries with data. For a definition, pass an updater.",
    ja: "キャッシュに書き、実行中の取得を終わらせます。`value` はデータか updater（`(old, { input }) => data`）です。updater はデータのあるエントリに対してだけ実行します。定義には updater を渡します。",
  },
  "client.invalidate": {
    call: "client.invalidate(scope?)",
    en: "Refetches entries that are on the screen or loading, and marks the others stale. Without a scope, it covers the whole cache.",
    ja: "画面に表示中か取得中のエントリを再取得し、ほかのエントリを stale にします。スコープを省略すると、キャッシュ全体が対象になります。",
  },
  "client.mutate": {
    call: "client.mutate(mutation, { input })",
    en: "Runs a mutation outside React.",
    ja: "React の外でミューテーションを実行します。",
  },
  "client.remove": {
    call: "client.remove(entry)",
    en: "Removes data that the server deleted. A component that shows it keeps it and does not refetch.",
    ja: "サーバーで削除されたデータを消します。表示中のコンポーネントは表示を続け、再取得しません。",
  },
  "client.clear": {
    call: "client.clear()",
    en: "Removes everything, also from the screen. On logout, leave the screen first.",
    ja: "画面に表示中のものも含めて、すべて消します。ログアウトでは先にその画面から移動します。",
  },
  defineQueries: {
    call: "defineQueries(namespace, definitions)",
    en: "Defines queries. Each definition takes these options. When `fn` is the only option, pass the function itself.",
    ja: "クエリを定義します。それぞれの定義には次のオプションを書きます。オプションが `fn` だけなら、関数をそのまま渡せます。",
  },
  infinite: {
    call: "infinite(options)",
    en: "Makes a definition of an infinite query for `defineQueries`.",
    ja: "`defineQueries` に渡す無限クエリの定義を作ります。",
  },
  useQuery: {
    call: "useQuery(entry)",
    en: "Reads an entry. Suspends until it has data, then returns an object with these properties.",
    ja: "エントリを読みます。データが届くまで suspend し、次のプロパティを持つオブジェクトを返します。",
  },
  useQueries: {
    call: "useQueries(entries)",
    en: "Reads an array of entries, and fetches them in parallel. Returns an array of the results of `useQuery`, in the same order.",
    ja: "エントリの配列を読みます。取得は並列に行い、`useQuery` の結果を渡した順の配列で返します。",
  },
  useIsFetching: {
    call: "useIsFetching(scope?)",
    en: "Returns `true` while an entry in the scope fetches. Without a scope, it covers the whole cache.",
    ja: "スコープの中のエントリを取得している間、`true` を返します。スコープを省略すると、キャッシュ全体が対象になります。",
  },
  describeScope: {
    call: "describeScope(scope)",
    en: "Returns the names and input of a scope.",
    ja: "スコープの名前と `input` を返します。",
  },
  defineMutation: {
    call: "defineMutation(options)",
    en: "Defines a mutation. When `fn` is the only option, pass the function itself.",
    ja: "ミューテーションを定義します。オプションが `fn` だけなら、関数をそのまま渡せます。",
  },
  useMutation: {
    call: "useMutation(mutation)",
    en: "Returns `mutate` and `action`.",
    ja: "`mutate` と `action` を返します。",
  },
  mutate: {
    call: "mutate(call)",
    en: "Runs the mutation, and returns a [`MutationResult`](/errors#mutations). `call` is an object with these properties.",
    ja: "ミューテーションを実行し、[`MutationResult`](/errors#mutations) を返します。`call` は次のプロパティを持つオブジェクトです。",
  },
  action: {
    call: "action(state, call)",
    en: 'Does the same for `useActionState`. With `"reset"` as the call, it returns `null`.',
    ja: '`useActionState` に渡して使う `mutate` です。`call` に `"reset"` を渡すと `null` を返します。',
  },
  injectQueryData: {
    call: "injectQueryData(client, options?)",
    en: "Returns a `TransformStream` that adds the client's data to the HTML.",
    ja: "クライアントのデータを HTML に加える `TransformStream` を返します。",
  },
  receiveQueryData: {
    call: "receiveQueryData(client)",
    en: "Puts the data that `injectQueryData` sent into the client.",
    ja: "`injectQueryData` が送ったデータをクライアントに入れます。",
  },
  noop: {
    call: "noop()",
    en: "Does nothing. Use it to ignore an error, as in `client.query(entry).catch(noop)`.",
    ja: "何もしません。`client.query(entry).catch(noop)` のように、エラーを無視するときに使います。",
  },
} satisfies Readonly<Record<CallName, CallText>>;

export const descriptions = {
  queriesOptions: {
    staleTime: STALE_TIME,
    gcTime: GC_TIME,
    refetchOnWindowFocus: {
      en: "Refetches stale entries on the screen when the user returns to the page",
      ja: "ユーザーがページに戻ったときに、表示中の stale なエントリを再取得する",
    },
    refetchOnReconnect: {
      en: "Refetches stale entries on the screen when the network returns",
      ja: "ネットワークが復帰したときに、表示中の stale なエントリを再取得する",
    },
    onError: {
      en: "Runs after each failed fetch. The second argument is [below](#second-argument-of-onerror)",
      ja: "取得が失敗するたびに実行する。2つ目の引数は[下の表](#second-argument-of-onerror)のとおり",
    },
  },
  onErrorContext: {
    entry: { en: "The entry that failed", ja: "取得に失敗したエントリ" },
    hasData: {
      en: "`true` when the entry has data from an earlier fetch or `set`",
      ja: "以前の取得か `set` によるデータがエントリにあれば `true`",
    },
  },
  definitionOptions: {
    fn: {
      en: "Fetches the data. The second argument is [below](#second-argument-of-fn)",
      ja: "データを取得する。2つ目の引数は[下の表](#second-argument-of-fn)のとおり",
    },
    staleTime: STALE_TIME,
    gcTime: GC_TIME,
  },
  queryContext: {
    signal: {
      en: "Aborts when `invalidate`, `set`, `remove`, or `clear` ends the fetch. While the next page of an infinite query loads, it also aborts when newer data from `injectQueryData` arrives",
      ja: "`invalidate`、`set`、`remove`、`clear` が取得を終わらせると abort する。無限クエリの次のページを取得している間は、キャッシュより新しいデータが `injectQueryData` から届いたときも abort する",
    },
    client: {
      en: "The client. After a `clear()`, its `set` writes nothing",
      ja: "クライアント。`clear()` のあとはこの `set` を呼んでも何も書かない",
    },
  },
  result: {
    data: { en: "The data, with optimistic values applied", ja: "楽観的な値を反映したデータ" },
    confirmed: { en: "The data without optimistic values", ja: "楽観的な値を含まないデータ" },
    fetchNextPage: {
      en: "Loads the next page. The promise does not reject",
      ja: "次のページを読み込む。Promise は reject しない",
    },
    hasNextPage: {
      en: "`false` when `getNextPageParam` returns `undefined` or `null`",
      ja: "`getNextPageParam` が `undefined` か `null` を返すと `false`",
    },
  },
  infiniteOptions: {
    fn: {
      en: "Fetches one page. The second argument also has `pageParam`",
      ja: "1ページ分を取得する。2つ目の引数には `pageParam` も入る",
    },
    initialPageParam: { en: "The `pageParam` of the first page", ja: "最初のページの `pageParam`" },
    getNextPageParam: {
      en: "Returns the `pageParam` of the next page, or `undefined` or `null` when there is none. The argument is [below](#argument-of-getnextpageparam)",
      ja: "次のページの `pageParam` を返す。次のページがなければ `undefined` か `null` を返す。引数は[下の表](#argument-of-getnextpageparam)のとおり",
    },
    staleTime: STALE_TIME,
    gcTime: GC_TIME,
  },
  nextPageContext: {
    lastPage: { en: "The last loaded page", ja: "読み込んだ最後のページ" },
    allPages: { en: "Every loaded page, in order", ja: "読み込んだすべてのページを順に並べた配列" },
    lastPageParam: { en: "The `pageParam` of `lastPage`", ja: "`lastPage` の `pageParam`" },
    allPageParams: {
      en: "The `pageParam` of each page in `allPages`",
      ja: "`allPages` の各ページの `pageParam`",
    },
  },
  infiniteData: {
    pages: { en: "Every loaded page, in order", ja: "読み込んだすべてのページを順に並べた配列" },
    pageParams: {
      en: "The `pageParam` of each page in `pages`",
      ja: "`pages` の各ページの `pageParam`",
    },
  },
  scopeDescription: {
    namespace: { en: "The first argument of `defineQueries`", ja: "`defineQueries` の1つ目の引数" },
    definition: {
      en: "The name of the definition. Absent when the scope is a namespace",
      ja: "定義の名前。スコープが名前空間のときは入らない",
    },
    input: { en: "The input of an entry", ja: "エントリの `input`" },
  },
  mutationOptions: {
    fn: {
      en: "Takes `input`, and sends the change to the server",
      ja: "`input` を受け取り、変更をサーバーに送る",
    },
    updates: {
      en: "Writes the response to the cache. The argument is [below](#argument-of-updates)",
      ja: "レスポンスをキャッシュに書く。引数は[下の表](#argument-of-updates)のとおり",
    },
    invalidates: {
      en: "The scopes to invalidate, as an array or a function of `{ input, data }`",
      ja: "invalidate するスコープ。配列か、`{ input, data }` を受け取って配列を返す関数で書く",
    },
    awaits: {
      en: "The scopes whose refetch the mutation waits for, in the same form",
      ja: "再取得が終わるのを待つスコープ。書き方は `invalidates` と同じ",
    },
    toError: {
      en: "Converts what `fn` threw. Without it, the client's `toError` runs",
      ja: "`fn` が throw したものを変換する。省略すると、クライアントの `toError` を使う",
    },
  },
  updatesContext: {
    input: { en: "The input of the call", ja: "呼び出しの `input`" },
    data: { en: "What `fn` returned", ja: "`fn` が返した値" },
    set: { en: "The same as `client.set`", ja: "`client.set` と同じ" },
    remove: { en: "The same as `client.remove`", ja: "`client.remove` と同じ" },
  },
  mutationCall: {
    input: {
      en: "The input of `fn`. Leave it out when `fn` takes none",
      ja: "`fn` に渡す `input`。`fn` が受け取らなければ省略する",
    },
    optimistic: {
      en: "Calls `set(entry, value)` for each [predicted value](/mutations#optimistic-updates)",
      ja: "[予測した値](/mutations#optimistic-updates)ごとに `set(entry, value)` を呼ぶ",
    },
  },
  injectQueryDataOptions: {
    nonce: { en: "The CSP nonce of each script", ja: "各スクリプトに付ける CSP の nonce" },
    serialize: {
      en: "Returns a JavaScript expression for the data, and must escape it. The default uses `JSON.stringify`",
      ja: "データを表す JavaScript の式を返す。エスケープもこの関数で行う必要がある。既定では `JSON.stringify` を使う",
    },
  },
} satisfies { readonly [N in keyof Tables]: Rows<Tables[N]> };
