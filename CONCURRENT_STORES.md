# Concurrent Stores 対応設計

React の外部ストア向け並行 API (Concurrent Stores) が安定版に入ったとき、公開 API を変えずに `@nkfr26/query` の React 配送層だけを置き換えるための設計メモ。2026年12月時点で React 側の仕様は確定していないため、現行の構造との対応と置き換え時に確認する条件を記録する。

## 現在の構造と 2 経路モデル

`@nkfr26/query` はキャッシュ本体 (`src/core/`) と React の配送層 (`src/react/use-base-query.ts`、`src/react/use-is-fetching.ts`) を分け、通知経路を「データ経路」と「取得状態経路」の 2 つに分離している。

### コア層 (`src/core/`)

キャッシュ本体 (`src/core/query-client.ts`) は `createNotifier` (`src/core/notify.ts`) を通して次の microtask で各購読先へ通知を届ける。同じ microtask 内の複数回の通知は通知先ごとに 1 回にまとまり、1 回でも `urgent: true` が含まれれば `urgent: true` で届く (`INVARIANTS.md` N1)。

データ経路 (`notifyData`) はエントリのデータが変わったとき、データのない状態で取得に失敗したとき、または `clear()` でデータが消えたときだけデータ観測者 (`query.observers`) へ通知する (`INVARIANTS.md` N2)。`setData` と既存記録への `hydrate` は構造共有 (`replaceEqualDeep`) の結果として前のデータがないか `!Object.is(previous, next)` のときだけ `urgent: false` で通知し、`run` はデータを持たない記録 (`current.kind !== "data"`) の取得が失敗したときだけ `urgent: false` で通知する。`clear()` は記録のデータを空にして `urgent: true` で通知する。`startFetch`、データ保持中の再取得失敗 (`run`)、`remove` はデータ参照が変わらないため通知しない。

取得状態経路 (`notifyFetching`) は `useIsFetching(scope?)` が登録する受動的な観測者 (`fetchingObservers`) へ通知する。`startFetch` で記録の取得状態が `false -> true` になったときと `clear()` で取得を中断したときは対象スコープに一致する観測者へ `urgent: true` で通知し、取得の終了 (`run`) や書き込み (`setData`)・削除 (`remove`) による中断で `true -> false` になったときは `urgent: false` で通知する。配送時に最新の `isFetching(scope)` を計算して渡すため、同じ microtask 内の往復 (`false -> true -> false`) は最新値 1 回にまとまる。

### React 配送層 (`src/react/`)

React 配送層は安定版 React 19 上で動き、2 つの経路をそれぞれのフックで受け取る。

データ経路 (`src/react/use-base-query.ts`) は `useQuery` と `useQueries` が使う。エントリのスナップショットを `useState` に持ち、`urgent: false` は `startTransition` の中で、`urgent: true` (`clear()`) は `startTransition` の外で書き込む。返り値は `{ data, confirmed }` (無限スクロールでは `fetchNextPage` と `hasNextPage` を含む) の不変なプレーンオブジェクトであり、getter によるプロパティ追跡や `select` は持たない。Action の待機中に `client.remove` や `client.clear` でデータ記録が消えたことをコミット前に検出するため、`usePresent` だけ購読なしの `useSyncExternalStore` を使う。楽観的更新は `useOptimistic` と `QueryClient` の `hold` / `release` / `held` で構成する。

取得状態経路 (`src/react/use-is-fetching.ts`) は `useIsFetching(scope?)` が使う。`boolean` を `useState` に持ち、`urgent: true` (`true` への変化と `clear()`) は `startTransition` の外で、通常の `false` への変化は `startTransition` の中で書き込む。これにより、取得開始のインジケータは即座に表示され、取得完了によるインジケータの消去は新しいデータのコミットと揃う。受動的な購読であり、suspend、取得の開始、GC の抑止は行わない。

## React 側の進捗 (2026年12月時点)

2026年12月時点で Concurrent Stores は安定版に収録されておらず、RFC も確定していない。React リポジトリの実験 PR ([facebook/react#38728](https://github.com/facebook/react/pull/38728)、`[React] Add experimental createStore and use(store)`、head `487b0a9`、`#38698`・`#38706`・`#38725`・`#38730` の上に積まれた変更) では、`enableStore` フラグ裏で次の設計が試されている。

ストアは `unstable_createStore(initialValue, reducer?)` で作り、`use(store)` で値を読んで購読する。`use(store)` は条件分岐の中でも呼べ、読まれなかったストアには購読されない。更新は `store.update(nextValue)` を使い、既定で transition として扱われる。同期的に画面へ出す必要があるときだけ `flushSync(() => store.update(...))` で包む。reducer を渡した場合は `update` の中で同期的に次の値を計算する。

セレクタ API は提供されず、`Object.is` による同値判定とストア分割、React Compiler によるメモ化を前提とする。また `flushSync` は同じストアへの保留中の transition 書き込みとその関連更新 (companion updates) もまとめてフラッシュする (PR `#38728` コミット `59fd5cd`)。

現時点の実装では 1 つのストアを同時に使えるのは 1 つの React root (`store._owner`) に限られる。SSR (Fizz) では初期値 (`_initial`) を描画してハイドレーションにも使い、ハイドレーションが suspend した場合は整合性を保つためストアの transition が待機できる。Server Components での読み取りと Flight 経由の受け渡しは拒否される。

## Concurrent Stores との 1 対 1 対応

`@nkfr26/query` の公開 API と 2 経路モデルは PR `#38728` の前提とそのまま対応するように設計してある。

| 要素 | 現在の実装 (安定版 React 19) | Concurrent Stores 導入後 |
| --- | --- | --- |
| データ購読 (`useQuery` / `useQueries`) | エントリごとのデータ経路 (`notifyData`) + `useState` + `startTransition` | エントリごとのデータ用ストア + `use(dataStore)`。`setData` / `hydrate` は `dataStore.update(...)`、`clear()` は `flushSync(() => dataStore.update(empty))` |
| 取得状態の購読 (`useIsFetching`) | スコープ単位の取得状態経路 (`notifyFetching`) + `useState` + `startTransition` | スコープごとの取得状態用ストア + `use(fetchingStore)`。`false -> true` と `clear()` は `flushSync`、通常の `true -> false` は `fetchingStore.update(false)` |
| 取得開始と保留中データの分離 | 経路分離により `startFetch` はデータ経路へ通知しない | データ用ストアと取得状態用ストアが別インスタンスのため、`fetchingStore` への `flushSync` が `dataStore` の保留中 transition を一緒にフラッシュしない |
| 再描画の抑制 | 構造共有 + `!Object.is` 通知抑制 + フック分離 + React Compiler | 構造共有 + ストアの `Object.is` 判定 + ストア分割 + React Compiler |

置き換えで削除・簡素化できるのは React 配送層の内部だけである。コンポーネントごとの `useState` 複製、`useEffect` での購読と描画からマウントまでの差分補正、`usePresent` の購読なし `useSyncExternalStore` (ストア自身が transition 中の一貫性を保てる場合)、および Action の実行中に transition の外でマウントした `useQuery` と既存コンポーネントの間で表示が食い違う問題 (`SPEC.md`「キャッシュの変更の届け方」の tearing) が対象になる。

一方、`useOptimistic` による楽観的更新、Suspense と `use` による初回取得、1 秒の規則 (`MIN_SUSPENSE_TIME_MS`)、構造共有 (`replaceEqualDeep`)、受動的な `useIsFetching`、`queries.onError` と Error Boundary によるエラー処理はクエリの仕様としてそのまま残る。

## 置き換え時に確認する条件

安定版 API が確定した段階で、仕様 (`SPEC.md`) を崩さずに React 配送層を置き換えられるかを次の 3 点で確認する。

### 1. `flushSync` を呼べる位置と緊急更新の扱い

現在の緊急更新 (`urgent: true`) は `startTransition` の外での通常の `setState` であり、microtask (`createNotifier`) や `useEffect` の中から呼べる。描画からマウントまでの間に `useLayoutEffect` で `clear()` や取得開始が起きるケースも `tests/react/delivery.test.tsx` と `tests/react/delivery.oracle.test.tsx` で検証している。

一方、`flushSync` はレンダリング中やライフサイクル内からは呼べない。コアからの通知は microtask 経由のため同期呼び出しの多くは避けられるが、安定版 API に `flushSync` 以外の非 transition 更新が用意されるか、`flushSync` を呼べる位置にどの制約が残るかを確認する。

### 2. 複数 root での `QueryClient` 共有

PR `#38728` の時点では 1 つのストアを同時に使えるのは 1 つの React root (`store._owner`) に限られる。1 つの `QueryClient` を複数 root で共有するケース (`tests/react/delivery.test.tsx`) を維持するには、安定版で複数 root 共有が対応されるかを確認する。未対応のまま置き換える場合は、`QueryProvider` (root) ごとにストアの複製を持つアダプタ層を置く。

### 3. SSR ハイドレーションとストア初期値

PR `#38728` の SSR (Fizz) ではストアの初期値 (`_initial`) がサーバー描画とハイドレーションの基準になる。`@nkfr26/query` のストリーミング SSR では `receiveQueryData(client)` が HTML ストリームに差し込まれた `<script>` からキャッシュへ逐次データを入れるため、ハイドレーション開始前に入ったデータを各エントリのストア初期値として作れるか、ハイドレーション中に後から届くデータの更新がハイドレーション不整合を起こさないかを確認する。

## 関連ファイル

- 仕様: `SPEC.md` (「キャッシュの変更の届け方」「再描画を減らす仕組み」「React Compiler」「クエリのエラー」)
- 不変条件: `INVARIANTS.md` (C2、N1、N2、U1〜U4)
- コア通知: `src/core/query.ts`、`src/core/query-client.ts`、`src/core/notify.ts`
- React 配送層: `src/react/use-base-query.ts`、`src/react/use-is-fetching.ts`
- 配送テスト: `tests/react/delivery.oracle.test.tsx`、`tests/react/delivery.property.test.tsx`、`tests/react/delivery.test.tsx`
