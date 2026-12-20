# Concurrent Stores 対応設計

React が外部のストアを並行機能に対応させる API を出したときに、`@nkfr26/query` がその API を使うための設計メモ。公開 API を変えずに React 配送層の中身だけを置き換える案を中心に書くが、公開 API を変える案も除かない。例えば、利用者が `use()` でクエリを直接読む形にすると、条件分岐の中でも読める。「置き換え先との対応」と「置き換え時に確認する条件」は、中身だけを置き換える場合について書く。2026年12月時点では、どの API に置き換えるかも React 側の仕様も決まっていないため、現行の構造との対応、置き換えるときに確認する条件、見直すきっかけを記録する。

## 現在の構造と 2 経路モデル

`@nkfr26/query` はキャッシュ本体 (`src/core/`) と React の配送層 (`src/react/use-base-query.ts`、`src/react/use-is-fetching.ts`) を分け、通知経路を「データ経路」と「取得状態経路」の 2 つに分離している。

### コア層 (`src/core/`)

キャッシュ本体 (`src/core/query-client.ts`) は `createNotifier` (`src/core/notify.ts`) を通して次の microtask で各購読先へ通知を届ける。同じ microtask 内の複数回の通知は通知先ごとに 1 回にまとまり、1 回でも `urgent: true` が含まれれば `urgent: true` で届く (`INVARIANTS.md` N1)。

データ経路 (`notifyData`) はエントリのデータが変わったとき、データのない状態で取得に失敗したとき、または `clear()` でデータが消えたときだけデータ観測者 (`query.observers_`) へ通知する (`INVARIANTS.md` N2)。`setData` と既存記録への `hydrate` は前のデータがないか、構造共有 (`replaceEqualDeep`) の結果が `!Object.is(previous, next)` のときだけ `urgent: false` で通知し、`run` はデータを持たない記録 (`current.kind_ !== SETTLED_DATA`) の取得が失敗したときだけ `urgent: false` で通知する。`clear()` は記録のデータを空にして `urgent: true` で通知する。`startFetch`、データ保持中の再取得失敗 (`run`)、`remove` はデータ参照が変わらないため通知しない。

取得状態経路 (`src/core/fetching.ts`) は `useIsFetching(scope?)` が登録する受動的な観測者 (`observers`) へ通知する。`clear()` で取得を中断したときは `cleared: true`、取得の開始 (`startFetch`) や終了 (`run`)・書き込み (`setData` / `hydrate`)・削除 (`remove`) による中断は `cleared: false` で対象スコープの観測者へ通知する。配送時に最新の `isFetching(scope)` を計算し、`next || cleared` を `urgent` として渡すため、同じ microtask 内の往復 (`false -> true -> false`) は最新値 1 回にまとまり、`clear()` を伴わない通常の終了が `urgent: true` になることはない。観測者ごとに最後に届けた状態 (`DELIVERED_IDLE` / `DELIVERED_PENDING_IDLE` / `DELIVERED_ACTIVE`) を覚えておき、値が変わらない通知は届けない。ただし、前に `urgent: false` で届けた値は transition の中で待っていることがあるため、今回の通知が `urgent: true` なら同じ値でも届ける。

### React 配送層 (`src/react/`)

React 配送層は安定版 React 19 上で動き、2 つの経路をそれぞれのフックで受け取る。

データ経路 (`src/react/use-base-query.ts`) は `useQuery` と `useQueries` が使う。エントリのスナップショットを `useState` に持ち、`urgent: false` は `startTransition` の中で、`urgent: true` (`clear()`) は `startTransition` の外で書き込む。返り値は `{ data, confirmed }` (無限スクロールでは `fetchNextPage` と `hasNextPage` を含む) の不変なプレーンオブジェクトであり、getter によるプロパティ追跡や `select` は持たない。transition の待機中に `client.remove` や `client.clear` でデータ記録が消えたことをコミット前に検出するため、`usePresent` だけ購読なしの `useSyncExternalStore` を使う。React が Suspense の中身の表示を遅らせたコミットでは、この検出は働かない (`SPEC.md`「キャッシュの変更の届け方」)。楽観的更新は `useOptimistic` と `src/core/optimistic.ts` の `hold` / `held_` で構成する。

取得状態経路 (`src/react/use-is-fetching.ts`) は `useIsFetching(scope?)` が使う。スコープとクライアントを1つの `useState` に持ち、届いた取得状態はスコープごとに作るトークン (`idle` と `active`) として別の `useState` に持つ。React は描画の中で書いた state を、Action が止めた更新が同じフックにないときだけ残すので、スコープの切り替えは取得状態と別の state にしている。`urgent: true` (`true` への変化と `clear()`) は `startTransition` の外で、通常の `false` への変化は `startTransition` の中で書き込む。これにより、取得開始のインジケータは即座に表示され、取得完了による消去は新しいデータのコミットと揃う。受動的な購読であり、suspend、取得の開始、GC の抑止は行わない。

## React 側の進捗 (2026年12月時点)

2026年12月時点で、外部のストアを並行機能に対応させる API は安定版に収録されておらず、RFC も確定していない。React リポジトリの実験 PR ([react/react#38728](https://github.com/react/react/pull/38728)、`[React] Add experimental createStore and use(store)`) では、`enableStore` フラグの裏で `createStore` が試されている。この PR は `#38698`・`#38706`・`#38725`・`#38730` の上に積まれた変更で、2026年12月14日時点の head は `7e52f52` である。この日にレビュー対応の commit が 11 件入り、別の root が前のストアの transition を持つときの tearing を防ぐ修正も含まれている。

ストアは `unstable_createStore(initialValue, reducer?)` で作り、`use(store)` で値を読んで購読する。`use(store)` は条件分岐の中でも呼べ、読まれなかったストアは購読しない。更新は `store.update(nextValue)` を使い、既定で transition として扱われる。同期的に画面へ出す必要があるときだけ `flushSync(() => store.update(...))` で包む。reducer を渡した場合は `update` の中で同期的に次の値を計算する。描画中にストアを更新すると、開発時に警告を出す。

セレクタ API は提供されず、`Object.is` による同値判定とストア分割、React Compiler によるメモ化を前提とする。PR の作者 (rickhanlonii) によると、条件付きの購読と React Compiler のメモ化だけの `use(store)` が、セレクタを持つ全体のストアより速かった。セレクタが勝つ場面は、データを小さなストアに分ける、ストアを入れ子にする、weak memo cache を書く、のどれかで補う考えである。また `flushSync` は同じストアへの保留中の transition の書き込みとその関連更新 (companion updates) もまとめてフラッシュする (PR `#38728` コミット `59fd5cd`)。

現時点の実装では 1 つのストアを同時に使えるのは 1 つの React root (`store._owner`) に限られる。SSR (Fizz) では初期値 (`_initial`) を描画してハイドレーションにも使い、ハイドレーションが suspend した場合は整合性を保つためストアの transition が待機できる。Server Components での読み取りと Flight 経由の受け渡しは拒否される。

PR のコメントで、作者は `createStore` を、コンポーネントの外に置く React の state (Jotai のような atom) と説明している。flux 風のストアの置き換えや、外部のストアがつなぐための API ではない。外部のストアをつなぐ用途には `use(observer)` が考えられている。`useSyncExternalStore` の代わりに、並行機能に対応した形で購読する API である。既定で transition にする点は、公開の直前に決めた。作者は、理由があれば変わりうるとしている。同期で出す更新には `createOptimisticStore` を作っている。

関連する変更として、Suspense の fallback の throttle を変える実験的なオプションが入った ([react/react#38692](https://github.com/react/react/pull/38692))。Suspense の `unstable_throttle` が root とサーバーのオプション `unstable_suspenseThrottle` を 1 つの境界で上書きする。既定は 300 ms のままで、React は中身を描画しておき、コミットを遅らせる。

ほかのデータ取得ライブラリでは、RTK Query が、suspend するコンポーネントが描画の中で取得を始める `useSuspenseQuery` ([reduxjs/redux-toolkit#5693](https://github.com/reduxjs/redux-toolkit/pull/5693)) を draft に戻した。代わりに、親が取得を始めて Suspense の下で読む `useStartQuery` と `useReadQuery` を試している ([reduxjs/redux-toolkit#5703](https://github.com/reduxjs/redux-toolkit/pull/5703))。Apollo の `useBackgroundQuery` と `useReadQuery` と同じ形である。

## 置き換え先との対応

置き換え先の API は決まっていない。次の表は PR `#38728` の `createStore` に置き換える場合の対応である。外部のストア向けの `use(observer)` が公開されたら、この表を見直す。

| 要素 | 現在の実装 (安定版 React 19) | `createStore` に置き換える場合 |
| --- | --- | --- |
| データ購読 (`useQuery` / `useQueries`) | エントリごとのデータ経路 (`notifyData`) + `useState` + `startTransition` | エントリごとのデータ用ストア + `use(dataStore)`。`setData` / `hydrate` は `dataStore.update(...)`、`clear()` は `flushSync(() => dataStore.update(empty))` |
| 取得状態の購読 (`useIsFetching`) | スコープ単位の取得状態経路 (`notifyFetching`) + `useState` + `startTransition` | スコープごとの取得状態用ストア + `use(fetchingStore)`。`false -> true` と `clear()` は `flushSync`、通常の `true -> false` は `fetchingStore.update(false)` |
| 取得開始と保留中データの分離 | 経路分離により `startFetch` はデータ経路へ通知しない | データ用ストアと取得状態用ストアが別インスタンスのため、`fetchingStore` への `flushSync` が `dataStore` の保留中 transition を一緒にフラッシュしない |
| 再描画の抑制 | 構造共有 + `!Object.is` 通知抑制 + フック分離 + React Compiler | 構造共有 + ストアの `Object.is` 判定 + ストア分割 + React Compiler |

表の `flushSync` は PR `#38728` の時点で同期の更新に使う方法である。`createOptimisticStore` が公開されれば、同期の更新はそちらに替わりうる。

置き換えで削除や簡素化を見込めるのは、React 配送層の内部だけである。コンポーネントごとの `useState` 複製、`useEffect` での購読と描画からマウントまでの差分補正、`usePresent` の購読なし `useSyncExternalStore` (ストア自身が transition 中の一貫性を保てる場合)、および Action の実行中に transition の外でマウントした `useQuery` と既存コンポーネントの間で表示が食い違う問題 (`SPEC.md`「キャッシュの変更の届け方」の tearing) が対象になる。

一方、`useOptimistic` による楽観的更新、Suspense と `use` による初回取得、1 秒の規則 (`MIN_SUSPENSE_TIME_MS`)、構造共有 (`replaceEqualDeep`)、受動的な `useIsFetching`、`queries.onError` と Error Boundary によるエラー処理はクエリの仕様としてそのまま残る。

## 置き換え時に確認する条件

安定版 API が確定した段階で、仕様 (`SPEC.md`) を崩さずに React 配送層を置き換えられるかを次の 5 点で確認する。

### 1. 同期の更新の方法と呼べる位置

現在の緊急更新 (`urgent: true`) は `startTransition` の外での通常の `setState` であり、microtask (`createNotifier`) や `useEffect` の中から呼べる。描画からマウントまでの間に `useLayoutEffect` で `clear()` や取得開始が起きるケースも `tests/react/delivery.test.tsx` と `tests/react/delivery.oracle.test.tsx` で検証している。

一方、`flushSync` はレンダリング中やライフサイクル内からは呼べない。コアからの通知は microtask 経由のため同期呼び出しの多くは避けられるが、安定版で同期の更新に `flushSync` と `createOptimisticStore` のどちらを使うか、それを呼べる位置にどの制約が残るかを確認する。

### 2. 複数 root での `QueryClient` 共有

PR `#38728` の時点では 1 つのストアを同時に使えるのは 1 つの React root (`store._owner`) に限られる。1 つの `QueryClient` を複数 root で共有するケース (`tests/react/delivery.test.tsx`) を維持するには、安定版が複数 root での共有に対応するかを確認する。未対応のまま置き換える場合は、`QueryProvider` (root) ごとにストアの複製を持つアダプタ層を置く。

### 3. SSR ハイドレーションとストア初期値

PR `#38728` の SSR (Fizz) ではストアの初期値 (`_initial`) がサーバー描画とハイドレーションの基準になる。`@nkfr26/query` のストリーミング SSR では `receiveQueryData(client)` が HTML ストリームに差し込まれた `<script>` からキャッシュへ逐次データを入れるため、ハイドレーション開始前に入ったデータを各エントリのストア初期値として使えるか、ハイドレーション中に後から届くデータの更新がハイドレーション不整合を起こさないかを確認する。

### 4. 描画の中で始める取得

`useQuery` は、suspend するコンポーネントの描画の中で取得を始める (`useRendered` の `fetchOptimistic`)。PR `#38728` のストアは描画中の更新に警告を出す。RTK Query も同じ形の `useSuspenseQuery` を draft に戻し、親が取得を始めて Suspense の下で読む形を試している。理由は 3 つある。最初の描画で suspend したコンポーネントはマウントしないので購読を持てないこと、streaming SSR では描画の中で取得を始める副作用を追いにくいこと、promise を suspend するコンポーネントの上で持つという React チームの指針である。置き換えるときは、取得の開始をストアの外に残すか、取得を始める場所を描画の外へ移すかを決める。

### 5. 描画が読む値

PR `#38728` のストアでは、描画が読む値はその描画の lane で決まる。保留中の書き込みの lane を含む描画は最新の値 (`_transition`) を読み、含まない描画はコミット済みの値 (`_committed`) を読む (`readStore`)。Action が待っている間の transition の書き込みは Action の lane に入るので、Action の外の急ぎの描画はコミット済みの値を読む。PR のテスト「a reader that mounts during a transition shows the committed value, then updates with the transition」でも、transition が待っている間に急ぎの更新でマウントした読み手は、前からある読み手と同じコミット済みの値を出す。

現在の実装では、Action の途中に `clear()` でデータが消えたコンポーネントは、描画のたびにキャッシュの最新の値を読む。Action の途中に transition の外でマウントした `useQuery` は、マウントした時点のキャッシュの値を出す。どちらも前から表示しているコンポーネントと表示が違うことがある。置き換えると、どちらもコミット済みの値を出すので、表示の違いはなくなる。一方、`clear()` の後に Action の途中で再取得が終わっても、Action が終わるまで fallback のままになる。

置き換えるときは次の仕様とテストを書き直す。

- `SPEC.md`「キャッシュを消す操作」の節の例外。`clear()` でデータが消えたコンポーネントは、Action の途中に transition の外で描画し直されると、Action の途中でもキャッシュのデータを表示する
- `SPEC.md`「キャッシュの変更の届け方」の節の、Action の実行中に transition の外でマウントした `useQuery` の表示の違いの表と、この表を参照する「楽観的更新」の節の `confirmed` の説明
- `tests/react/delivery.oracle.test.tsx` の法則 `delivery/held`。Action の途中に初めてコミットしたコンポーネントが、そのときの値を出すことを前提にしている
- `tests/react/delivery.test.tsx` の「reads the latest cache after clear() until the Action ends, also once a fetch starts」と「reads the refetched data during an Action after clear() runs between render and mount」
- `tests/react/delivery.property.test.tsx` の「a component whose data clear() removed during an Action, for any later changes」。正解が「その描画の時点のキャッシュ」から「React が決める値」に変わるので、描画の中でキャッシュを読む `useCacheInRender` と、その `"use no memo"` も要らなくなる

## 見直すきっかけ

- `use(observer)` が公開されたら、「置き換え先との対応」の表を見直し、描画の中で取得を始める形を続けるかを決める (条件 4)。描画が読む値が `createStore` と同じかを確かめ、条件 5 の仕様とテストを書き直す
- `createOptimisticStore` が公開されたら、同期で届ける更新 (取得の開始と `clear()`) をそちらに移すかを決める。`useOptimistic` による楽観的更新を移すかも比べる
- 既定で transition にする点が変わったら、表の 3 列目と条件 1 を見直す
- 1 つのストアを複数の root で読めるようになったら、条件 2 のアダプタ層をなくす

## 関連ファイル

- 仕様: `SPEC.md` (「キャッシュの変更の届け方」「再描画を減らす仕組み」「React Compiler」「クエリのエラー」)
- 不変条件: `INVARIANTS.md` (C2、N1、N2、U1〜U4)
- コア通知: `src/core/query.ts`、`src/core/query-client.ts`、`src/core/fetching.ts`、`src/core/notify.ts`
- React 配送層: `src/react/use-base-query.ts`、`src/react/use-is-fetching.ts`
- 配送テスト: `tests/react/delivery.oracle.test.tsx`、`tests/react/delivery.property.test.tsx`、`tests/react/delivery.test.tsx`
