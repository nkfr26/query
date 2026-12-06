# @nkfr26/query の実装計画

SPEC.md のライブラリを、9つのコミット (Q1〜Q9) に分けて実装する。各コミットは1つの変更と、その変更を示す証拠を持つ。リモートがないので PR は作らず、`main` から切った `impl` ブランチにコミットを積む。`main` へは、Q9 (SSR のデータの受け渡し) まで済んでから、早送りで取り込む。`impl` のコミットはそのまま `main` の履歴になるので、誤ってコミットしたファイルは `impl` の履歴から除いておく。

`.claude/settings.json` は、エージェントによる tsconfig.json、vite.config.ts、`scripts/**` の編集を禁じている。そのため、Q1 の設定の差分は私が用意し、書き手が当てる。Q2 と Q3 は今の設定のまま進められるので、Q1 を待たない。Q1 が要るのは、JSX と DOM を使う Q4 からになる。

## 着地の順番と依存

```
Q2 定義とスコープ ─ Q3 キャッシュの核 ─┬─ Q4 React の読み取り ─┬─ Q5 ミューテーション ─ Q6 楽観的更新
Q1 設定 (書き手が当てる) ─────────────┘                       ├─ Q7 無限スクロール
                                                               └─ Q8 SSR ─ Q9 SSR のデータの受け渡し
```

| ID | 依存 | 触るファイル | 書き手のレビュー待ち |
| --- | --- | --- | --- |
| Q1 | なし | `tsconfig.json` と `vite.config.ts` (書き手が当てる)、`package.json`、`pnpm-lock.yaml` | なし |
| Q2 | なし | `src/core/define-queries.ts`、`src/core/utils.ts`、`src/core/describe-scope.ts`、`src/core/types.ts`、`src/**` と `tests/**` の仮置きの削除、`tests/core/**`、`examples/todos/queries.ts` | なし |
| Q3 | Q2 | `src/core/query-client.ts`、`src/core/query.ts`、`src/core/notify.ts`、`src/core/utils.ts`、`tests/core/**`、`tests/bundle/**` | なし |
| Q4 | Q1、Q3 | `src/react/**`、`src/core/focus.ts`、`tests/react/**`、`tests/browser/**`、`examples/todos/**` | あり |
| Q5 | Q4 | `src/core/define-mutation.ts`、`src/react/use-mutation.ts`、`tests/**/mutation*`、`examples/todos/mutations.ts`、`tests/bundle/**` | なし |
| Q6 | Q5 | `src/core/optimistic.ts`、`src/react/use-query.ts`、`src/core/define-mutation.ts`、`tests/**/optimistic*` | あり |
| Q7 | Q4 | `src/core/infinite.ts`、`tests/**/infinite*`、`examples/todos/projects.tsx`、`tests/bundle/**` | なし |
| Q8 | Q4 | `src/core/hydration.ts`、`src/react/query-provider.tsx`、`tests/**/ssr*` | なし |
| Q9 | Q8 | `src/core/transfer.ts`、`src/core/html-position.ts`、`src/core/hydration.ts`、`src/core/query-client.ts`、`src/core/query.ts`、`src/core/index.ts`、`tests/**/ssr*`、`tests/bundle/**`、`examples/todos/**` | あり |

Q5、Q7、Q8 は Q4 の後で並行できる。機能の処理は機能のモジュールが持つ規則 (SPEC「バンドルに入る処理」) があるので、触るファイルはほぼ分かれる。重なるのは `src/index.ts` の export と、クライアントの内部 API (`client[INTERNAL]`) だけになる。内部 API は Q4 のレビューで固め、Q5 以降は足すだけにする。並行するときは単位ごとに worktree を分け、`impl` への取り込みは1つずつ行う。

## 確かめた前提

計画の前に、設計を左右する前提を使い捨ての実験で確かめた。コードは `C:\Users\nkfr26\AppData\Local\Temp\claude\dca8fae6998fff91\59636766-c122-4211-95f9-74bbbeb153ad\scratchpad\spike\` にある。

- React 19.3.1 と happy-dom で、キャッシュの変更の届け方 (SPEC「キャッシュの変更の届け方」「楽観的更新」) をまねた小さなストアを動かした。結果は次のとおり
  | 場面 | 観測した commit |
  | --- | --- |
  | 呼び出し側が `useTransition` の中 | 楽観的な値が 1ms で出る。`fetching=true` は transition の外で 66ms に出る。117ms に届いた再取得の結果は出ず、133ms の完了時に `data=B confirmed=B callerPending=false` が1回の commit で出る |
  | 呼び出し側が transition の外 | 同じ並びになる。楽観的な値を当てる前の値に戻る描画はない |
  | 無関係な Action の実行中に、別の `startTransition` でキャッシュを変える | Action が終わるまで出ない |
  | Action がないとき | すぐに出る |
- React Router 8.5.3 (framework mode) と TanStack Start 1.170.0 で、SPEC の SSR の形を動かした。コードは同じ scratchpad の `ssr-spike\` と `ssr-spike-start\` にあり、データを差し込む試作 (`transfer.ts`、99行) は両方で同じものを使った。結果は次のとおり
  - ブラウザから API へのリクエストは、10回とも出なかった。差し込まない場合 (`?transfer=0`) は、3件とも取り直した。Q8 の実ブラウザのテストでも、データが HTML より 500ms 遅れて届くと取り直した
  - 1.5秒遅れて届く Suspense の境界も、届いた時点で hydrate された。24KB の境界が 16KB のチャンクに分かれても、データは境界の中身より前に入った。nonce の CSP を付けても動いた (React Router だけで試した)
  - React の書き出しの区切りは、チャンクの後に macrotask を1つ待ち、次のチャンクが来なければ区切りとみなして見分けた。背圧、要素への描画、JSON にできない値は試していない
  - AsyncLocalStorage の `run` の中で描画すると、後から再開する境界の `fn` もリクエストを読めた。React Router では、`run` を root の middleware に置くと loader にも届いた。Start では `getRequest()` で読めた。8人が同時にアクセスしても、データは混ざらなかった
  - `isbot` は HeadlessChrome と Node の `fetch` をボットとみなし、React Router の既定の `entry.server` はすべてが揃ってから返す。ストリーミングを測るときは、普通のブラウザの User-Agent を使う
- TypeScript 7.0.2 で、API の例の `todoQueries` (`fn` の中で自分の `detail` を参照する) は循環参照のエラーにならない。`fn` の型を双変にし、型パラメータの制約を `Record<string, DefInput<unknown, unknown>>` にすると、SPEC 731 行目どおり `({ signal }) => ...` の定義だけが `list()` で「引数が足りない」エラーになる

## 参照するコード

SPEC 11 行目の参照先は `C:\Users\nkfr26\query-refs\` に浅く clone してある。リポジトリの中に置くと、TanStack の `*.test.tsx` が vitest に拾われ、`include` のない tsconfig の型検査にも入るため。

| フォルダ | 中身 | 主に読む所 |
| --- | --- | --- |
| `tanstack-query` | TanStack Query の `main` | `packages/query-core/src/utils.ts` の `replaceEqualDeep` と `hashKey` |
| `tanstack-query-v6` | TanStack Query の `query-v6` | `query.ts` (取得と中断)、`infiniteQueryBehavior.ts`、`hydration.ts`、`focusManager.ts`、`onlineManager.ts` |
| `fate` | fate の `main` | `packages/fate/src/mutation.ts`、`packages/react-fate/` の Action の形 |
| `solid-router` | Solid Router の `main` | `src/data/query.ts` の `hashKey` と、action の後の再取得 |

## データの形

Q2 と Q3 の最初に、次の形を型として書く。名前は実装で変えてよいが、形は変えない。

- 定義の値 (Q2)。`defineQueries` は名前空間のオブジェクトを返す。名前空間の名前は symbol のキーに持ち、アプリの定義の名前とぶつけない (SPEC「スコープ」)。各定義は関数で、`{ namespace, name, fn, staleTime, gcTime, behavior }` を symbol のキーに持つ。`behavior` は取得の進め方で、普通のクエリはクライアントの既定、無限スクロールは `infinite` が渡すものを使う
- エントリ (Q2)。`{ [ENTRY]: { definition, input, key }, staleTime? }`。`key` は名前空間の名前、定義の名前、キーを並べ替えた `input` から作る文字列で、キャッシュの比較と SSR の目印に使う
- キャッシュの記録 (Q3)。エントリの `key` ごとに1つ持つ
  ```ts
  type Settled<T> =
    | { kind: "empty" }
    | { kind: "failed"; error: unknown; at: number }
    | { kind: "data"; data: T; at: number; error?: unknown };
  type Fetch = {
    promise: Promise<void>;
    controller: AbortController;
    target: "refetch" | "next-page";
  };
  type CacheRecord<T> = {
    entry: QueryEntry<T>;
    settled: Settled<T>;
    invalidated: boolean;
    fetch: Fetch | null;
    observers: Set<Observer<T>>;
  };
  ```
  データがあるか、失敗したか、まだないかを1つの値で表す。データがある状態の再取得の失敗は `data` の `error` に入る。「データがないまま失敗」と「データがあって失敗」を別の真偽値で持たない
- 通知 (Q3)。観測する側は `(snapshot, urgent)` を受け取る。`urgent` が true になるのは取得の開始と `clear()` だけで、React 側はそれ以外を `startTransition` の中で state に書く。通知は microtask でまとめる
- 楽観的な updater の置き場 (Q6)。ミューテーションの呼び出しごとに、`set` に渡したスコープと updater の組を持つ。捨てる時点はエントリごとに決める (SPEC「楽観的更新」の3つの時点)

## 検証の道具

- 単体: Vitest と happy-dom、`@testing-library/react`。公開の API から動かし、使う側に見える値を確かめる。React の描画の順番は commit ごとの記録 (useLayoutEffect で値を書き出す) と比べる
- 型: `*.test-d.ts` で SPEC の型の主張を確かめる。SPEC の例のコードはそのまま `examples/todos/` に置き、型検査を通す
- 実ブラウザ: Vitest のブラウザモード (`vite-plus/test/browser`、Playwright の Chromium) で `examples/todos/` の画面を動かす。各単位の「実ブラウザ」の項目は、場面と合格の条件を持つ
- バンドル: Q3 で `tests/bundle/` にテストを作る。`vite-plus` が再 export する Vite の `build` で、`tests/bundle/fixtures/` の入口ごとに本番ビルドする。min+gzip のバイト数を出し、各機能のモジュールに置いた目印の文字列が入っていないことを確かめる。各単位の「性能」の項目はこれを使う

## Q1 設定 (書き手が当てる)

- [x] 依存: なし
- [x] 触るファイル: `tsconfig.json` と `vite.config.ts` (書き手が当てる)、`package.json`、`pnpm-lock.yaml`
- [x] 変更: devDependencies に `react`、`react-dom`、`@types/react`、`@types/react-dom`、`@testing-library/react`、`happy-dom`、Playwright、`msw`、`ky` を足す。tsconfig に `jsx: "react-jsx"` を足す。vite.config.ts に、単体 (happy-dom) とブラウザ (`tests/browser/**`) の2つのテストの設定を書く。tsconfig と vite.config.ts の差分は、リポジトリの写しで動くことを確かめてから書き手に渡す
- [x] 見える結果: `vp test` が単体とブラウザの両方で、React の部品を1つ描画するテストを通す
- [x] 単体: `vp check` と `vp test` が通る
- [x] 実ブラウザ: Chromium で `<p>hello</p>` を描画し、テキストを読める
- [x] 性能: n/a。実行時のコードがない

## Q2 定義とスコープ

- [x] 依存: なし
- [x] 触るファイル: `src/core/define-queries.ts`、`src/core/utils.ts`、`src/core/describe-scope.ts`、`src/core/types.ts`、`src/core/index.ts`、`src/react/index.ts`、`src/index.ts`、`tests/**`、`examples/todos/queries.ts`
- [x] 変更: 仮置きの `core` と `react` の export とそのテストを消す。`defineQueries`、エントリ、`key` の文字列、`describeScope`、`QueryScope` と `QueryEntry` の型を作る (SPEC「スコープ」「関数の引数と名前」)。`defineQueries` に `#__NO_SIDE_EFFECTS__` を付ける
- [x] 見える結果: SPEC の「クエリの定義」の例 (`infinite` を除く) がそのまま型検査を通る
- [x] 単体: プロパティの順序が違う `input` が同じ `key` になる。`undefined` のプロパティは「ない」とみなす。`list()` と `list(undefined)` が同じエントリになる。`describeScope` が SPEC の表どおりの値を返す。スプレッドしたエントリが symbol のキーを保つ
- [x] 型: `({ signal }) => ...` の定義で `list()` がエラーになる。`(_, { signal }) => ...` は通る。エントリに `gcTime` を足すとエラーになる
- [x] 実ブラウザ: n/a。描画するものがない
- [x] 性能: n/a。バンドルの道具は Q3 で作る

## Q3 キャッシュの核

- [x] 依存: Q2
- [x] 触るファイル: `src/core/query-client.ts`、`src/core/query.ts`、`src/core/notify.ts`、`src/core/utils.ts`、`src/index.ts`、`tests/core/**`、`tests/bundle/**`
- [x] 変更: `createQueryClient` と、`query`、`get`、`set`、`invalidate`、`clear` を作る (SPEC「取得」「オプションを書く場所」「再描画を減らす仕組み」の構造共有、「既定値」)。取得を1つにする規則、中断の3つの場合 (invalidate、`set`、`clear()`)、`fn` が `undefined` を返したときの失敗、`queries.onError` を1回だけ呼ぶこと、`gcTime` (1秒より短くしない、サーバーでは定義の値を使わない) を含む。React 側が使う内部 API (観測の登録と、`urgent` 付きの通知) もここで作る
- [x] 見える結果: React なしで、SPEC の「クライアントのメソッド」の例がそのまま動く
- [x] 単体: 同じエントリへの同時の `query()` が1回だけ `fn` を呼ぶ。invalidate は実行中の取得を中断して取り直し、待っている側に新しい結果を返す。`set` は実行中の取得を中断し、待っている側に書いた値を返す。`clear()` は待っている側を reject する。`invalidate()` の promise は再取得が失敗しても resolve する。定義を渡した `get` は `[entry, T][]` を返す。updater はデータのないエントリに当たらない
- [x] 実ブラウザ: n/a。描画するものがない
- [x] 性能: `tests/bundle/` のテストで `tests/bundle/fixtures/query-only.ts` (`defineQueries` と `createQueryClient` だけを使う入口) の min+gzip を測り、基準値として記録する。基準値は 2091 bytes (`f08a4d6` の時点)

## Q4 React の読み取り (書き手のレビュー待ち)

- [x] 依存: Q1、Q3
- [x] 触るファイル: `src/react/query-provider.tsx`、`src/react/use-query.ts`、`src/react/use-queries.ts`、`src/core/focus.ts`、`src/index.ts`、`tests/react/**`、`tests/browser/**`、`examples/todos/**`
- [x] 変更: `QueryProvider` (関数とインスタンス。ブラウザでは関数ごとに1回だけ作る)、`useQueryClient`、`useQuery`、`useQueries` を作る (SPEC「データを読む」「キャッシュの変更の届け方」「Suspense 前提」「クエリのエラー」)。`use()` に同じ promise を渡す、変更を transition の中で届ける、取得の開始と `clear()` は transition の外で届ける、使われたプロパティの追跡、`select`、1秒の規則、データがないときだけ Error Boundary に投げる、を含む。フォーカスと再接続の監視は `QueryProvider` のマウントで始め、モジュールを読み込んだだけでは始めない
- [x] 見える結果: SPEC の `TodoPage`、`TodoTitle`、`EditTodoPage`、`TodoListPage` と「テスト」の節の2つのテストが動く
- [x] 単体: 実験の「無関係な Action の実行中の変更」と「Action がないときの変更」の commit の並びを、テストで再現する。マウントされないまま suspend した部品が、取得の後に再取得しない。データのない失敗の後、1秒以内の表示は再取得せずに throw する。`onReset` の `client.invalidate()` で再取得する
- [x] 実ブラウザ: `TodoListPage` を開き、一覧が出る。取得を失敗させると「There was an error!」が出て、「Try again」を押すと一覧が出る
- [x] 性能: `data` だけを読む部品は、`isFetching` が変わっても描画されない (描画回数 0)。`TodoTitle` は title が変わったときだけ描画される。バンドルは Q3 の基準値からの増分を記録し、理由を書く。`query-only.ts` は 2242 bytes (Q4 の直前は 2126 bytes。差は React 側が使う内部 API の分)。`useQuery` を描画する入口は 5988 bytes

## Q5 ミューテーション

- [x] 依存: Q4
- [x] 触るファイル: `src/core/define-mutation.ts`、`src/react/use-mutation.ts`、`src/index.ts`、`tests/**/mutation*`、`examples/todos/mutations.ts`、`tests/bundle/fixtures/with-mutation.ts`
- [x] 変更: `defineMutation`、`Register` の `mutationError`、`MutationError`、`MutationResult`、`useMutation` (`mutate` と `action`、`"reset"`)、`client.mutate` を作る (SPEC「ミューテーションの定義」「ミューテーション」「ミューテーションのエラー」)。流れの 2〜6 を作り、1 (楽観的な値) は Q6 に回す。既定の invalidate (すべて) と定義の `staleTime: Infinity` の除外、`updates` で書いたエントリの除外、再取得を待ってから終わること、`clear()` の前に始まったミューテーションがキャッシュを変えないこと、`toError` の使い分けとエスカレート、アプリの関数が throw したときの `reportError` を含む。`defineMutation` に `#__NO_SIDE_EFFECTS__` を付ける
- [x] 見える結果: SPEC の `AddTodoForm` (`optimistic` を除く) と Formisch の例が動く
- [x] 単体: `isPending` が false になる commit で、一覧が新しいデータになっている。`toError` が throw すると Error Boundary に届き、promise も reject する。`toError` を登録した型では `mutations.toError` を省くとエラーになる。`input` のあるミューテーションを `add()` と呼ぶとエラーになる
- [x] 実ブラウザ: `AddTodoForm` で追加すると、ボタンが押せるようになる描画と、一覧に追加した todo が出る描画が同じになる
- [x] 性能: `query-only.ts` にミューテーションの目印が入らない。`query-only.ts` と同じモジュールで `defineMutation` を呼んで使わない入口でも、目印が入らない。`query-only.ts` は 2348 bytes、ミューテーションを使う入口は 2699 bytes

## Q6 楽観的更新 (書き手のレビュー待ち)

- [x] 依存: Q5
- [x] 触るファイル: `src/core/optimistic.ts`、`src/core/define-mutation.ts`、`src/react/use-query.ts`、`src/react/use-queries.ts`、`tests/**/optimistic*`、`examples/todos/**`
- [x] 変更: ミューテーションの流れの 1 と、updater の置き場、`useQuery` での受け取り (`useOptimistic` と、ミューテーションが終わるまで続く自分の transition)、`confirmed` を作る (SPEC「楽観的更新」)。`optimistic` の `set` が指すエントリを必ず invalidate すること、updater を捨てる3つの時点、updater が throw したときに当てずに続けることを含む
- [x] 見える結果: SPEC の `ToggleTodoButton`、`AddTodoForm`、`TodoList` が動き、未確定の todo が半透明になる
- [x] 単体: 実験の「呼び出し側が `useTransition` の中」と「transition の外」の commit の並びを、テストで再現する。`fn` が失敗すると元の値に戻る。再取得が失敗すると、ミューテーションが終わった時点で元の値に戻る。ミューテーションの途中でマウントした部品にも updater が当たる
- [x] 実ブラウザ: `TodoList` で完了を切り替えると、すぐに半透明で切り替わる。そのあと元の値に戻る commit を挟まずに、サーバーの値と不透明の表示に変わる
- [x] 性能: `query-only.ts` の増分は、楽観的な値を受け取る処理の分だけになる (SPEC「バンドルに入る処理」)。増分を記録する。2348 bytes から 2551 bytes (+203)。ミューテーションの目印は入らない

## Q7 無限スクロール

- [x] 依存: Q4
- [x] 触るファイル: `src/core/infinite.ts`、`src/index.ts`、`tests/**/infinite*`、`examples/todos/projects.tsx`、`tests/bundle/fixtures/with-infinite.ts`
- [x] 変更: `infinite`、`fetchNextPage`、`hasNextPage`、全ページを順に取り直す再取得を作る (SPEC「無限スクロールのクエリ」)。再取得の途中の `fetchNextPage()`、次のページの取得中の invalidate、次のページの失敗を含む。`infinite` に `#__NO_SIDE_EFFECTS__` を付ける
- [x] 見える結果: SPEC の `Projects` が動く
- [x] 単体: 「Load More」を2回続けて押しても1ページだけ増える。次のページの取得中に invalidate すると、取り直した後に次のページが増える。次のページの失敗は Error Boundary に届かず、`error` に入る
- [x] 型: `getNextPageParam` の `lastPage` が `fn` の戻り値から推論される
- [x] 実ブラウザ: `Projects` で「Load More」を3回押すと4ページになり、読む間も今のページが出たままになる
- [x] 性能: `query-only.ts` に無限スクロールの目印が入らない。`query-only.ts` は 2603 bytes、無限スクロールを使う入口は 3040 bytes

## Q8 SSR

- [x] 依存: Q4
- [x] 触るファイル: `src/core/hydration.ts`、`src/react/query-provider.tsx`、`tests/**/ssr*`
- [x] 変更: 送る中身を作る関数と、受け取った中身をキャッシュに入れる関数を作る (SPEC「SSR」)。失敗したエントリは送らない。目印は `key` の文字列にする。サーバーではリクエストごとにクライアントを作る。公開は Q9 で行い、ここでは内部の関数にとどめる
- [x] 見える結果: `renderToReadableStream` で描画した `TodoPage` を、ブラウザで `hydrateRoot` すると、取り直さずに表示が続く
- [x] 単体: 失敗したエントリが送る中身に入らない。サーバーで作ったクライアントにタイマーが残らない
- [x] 実ブラウザ: ストリーミングで届いた HTML を hydrate する間、fallback に置き換わらず、`staleTime: 60 * 1000` の間はリクエストが出ない
- [x] 性能: `query-only.ts` に hydrate の目印が入らない。`query-only.ts` は 2698 bytes、送る中身を作る関数と受け取る関数を使う入口は 2852 bytes

## Q9 SSR のデータの受け渡し (書き手のレビュー待ち)

- [x] 依存: Q8
- [x] 触るファイル: `src/core/transfer.ts`、`src/core/html-position.ts`、`src/core/hydration.ts`、`src/core/query-client.ts`、`src/core/query.ts`、`src/core/index.ts`、`tests/**/ssr*`、`tests/bundle/**`、`examples/todos/api.ts`、`examples/todos/app.tsx`、`examples/todos/server.tsx`、`examples/todos/main.tsx`
- [x] 変更: `injectQueryData(client, { serialize, nonce })` と `receiveQueryData(client)` を作って公開する (SPEC の「SSR」の例と、設計判断の「SSR」)。Q8 の内部の関数を使い、次を含む
  - シェルのデータは `</head>` の前に、要素に描画する場合はストリームの先頭に入れる。後から取得したデータは、React が次に HTML を書き出すときの先頭に入れ、書き出しの途中には入れない。書き出しの区切りは、チャンクの後に macrotask が1つ過ぎても次のチャンクが来ないことで見分ける
  - レスポンスの送信が遅れると、1回の書き出しのチャンクが macrotask をまたいで届き、区切りを見誤る。そのため、差し込むのはタグを閉じる `>` の直後で、`<script>` などの生テキスト、`template`、`svg`、`math` の外の位置だけにし、区切りがその位置でなければ次のその位置に入れる (`src/core/html-position.ts`)
  - まだ送っていないエントリだけを送り、失敗したエントリは送らない
  - 既定では `JSON.stringify` の結果の `<` などをエスケープして入れる。`serialize` を渡すと、その戻り値をそのまま入れる。`nonce` は差し込む `<script>` に付ける。差し込んだ `<script>` は実行した後に自分を消す
  - `receiveQueryData` は、呼んだ時点までに届いたデータと、後から届くデータをキャッシュに入れる。受け取ったまま一度も読まれないエントリは、受け取ってからクライアント全体の `gcTime` が過ぎると消す。Q8 では `clear()` まで残っていた
  - 例のアプリの `api.ts` に SPEC の SSR の例のフックを足し、`server.tsx` と `main.tsx` を置く
  - シェルを送るタイマーの中で起きた例外は、ストリームのエラーにする。`transformer.cancel` を呼ばない実行環境では、取り消した後のタイマーの `enqueue` が捕まらない例外になり、Node のプロセスを落とすため
- [x] 見える結果: SPEC の SSR の例 (`api.ts`、`server.tsx`、`main.tsx`) がそのまま型検査を通り、動く。`server.tsx` の `handler` は Node で、`main.tsx` の手順は実ブラウザのテストで動かした
- [x] 単体: `document` に描画するとシェルのデータが `</head>` の前に入り、要素に描画するとストリームの先頭に入る。React の出力が要素の途中でチャンクに分かれても、データは境界の中身より前に入り、要素の途中には入らない。同じエントリを二度送らず、失敗したエントリを送らない。`</script>` を含む文字列を送っても `<script>` が途中で閉じない。`serialize` の戻り値がそのまま入り、`nonce` が付く。`hydrateRoot` の前に届いたデータも後から届いたデータも、`receiveQueryData` がキャッシュに入れる。受け取ったまま読まれないエントリは、クライアント全体の `gcTime` の後に消える。その前に `useQuery` で読むと、定義の `gcTime` に従う。例の `api` を AsyncLocalStorage の `run` の中で呼ぶと、そのリクエストの URL と Cookie で送り、2つのリクエストを同時に処理しても混ざらない
- [x] 実ブラウザ: `server.tsx` の形でストリーミングで描画したページを開くと、ブラウザから API へのリクエストが出ない。遅い Suspense の境界も、届いた時点で hydrate される。差し込んだ `<script>` が DOM に残らない。nonce の CSP を付けたページでも動く。React Router 8.5.3、TanStack Start 1.170.0、Hono 4.13.23 + Vite の spike でも、試作を公開の関数に替えて同じ結果になった
- [x] 性能: `query-only.ts` に送受信の目印が入らない。`with-ssr.ts` を2つの公開の関数を使う入口にし、バイト数を記録する。`query-only.ts` は 2739 bytes (Q8 の 2698 bytes から +41。受け取ったエントリのタイマーの分)、`with-ssr.ts` は 4396 bytes、`receiveQueryData` だけを使う入口は 2933 bytes (一時的な入口で計測)

## 進め方

各単位は `poteto-agent` に任せる。モデルは `~/.claude/rules/pstack-models.md` の `feature, refactoring` の行 (Opus、medium) を使う。渡すのはこのファイルの該当する節と SPEC.md の節名で、受け取った差分は私が読んでから取り込む。単位の箱がすべて埋まるまで次に進まない。Q4 と Q6 は、書き手が見てから次に進む。Q9 は、書き手が見てから `main` に取り込む。
