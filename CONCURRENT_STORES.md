# Concurrent Stores への移行メモ

React の外部ストア向け並行 API (Concurrent Stores) が安定版に入ったとき、`@nkfr26/query` の React 層を置き換えるための設計メモ。2026年12月時点で React 側の仕様は確定していないため、現行の構造との対応と移行時に確認する条件を記録する。

## 現在の構造

`@nkfr26/query` はキャッシュ本体 (`src/core/`) と React の配送層 (`src/react/use-base-query.ts`) を分けている。

キャッシュ本体は `QueryClient` 内部の `notify` (`src/core/query-client.ts`) から、`createNotifier` (`src/core/notify.ts`) を通して次の microtask で各 observer の `deliver(snapshot, urgent)` (`src/core/query.ts`) を呼ぶ。同じ microtask 内に複数回通知された記録は 1 回にまとまり、1 回でも `urgent: true` が含まれれば `urgent: true` で届く (`INVARIANTS.md` N1)。`urgent: true` で通知するのは取得の開始 (`startFetch`) とキャッシュの消去 (`clear()`) の 2 か所だけで、データ書き込み (`setData`)、取得失敗 (`run`)、`remove`、ページ更新 (`changed`) はすべて `urgent: false` で通知する。

React 層 (`src/react/use-base-query.ts`) はこの 2 種類の通知を受け取り、`SPEC.md` の「キャッシュの変更の届け方」どおりに配送する。各 `useQuery` と `useQueries` はエントリのスナップショットを `useState` に持ち、`urgent: false` の通知を `startTransition` の中で書き込むため、実行中の Action がある間はキャッシュの変更が画面に出ず、Action の完了と同時に反映される。

`urgent: true` の通知は `startTransition` の外で `setState` を呼ぶ。取得の開始時は `withFetchOf` で `settled` を変えず `fetch` (`isFetching: true`) だけを先に反映し、`clear()` 時はデータのないスナップショットへ切り替えてすぐに suspend させる。移行の待機中に別エントリのデータが消えた場合 (`client.remove` や `client.clear`) をコミット前に検出するため、`usePresent` だけ購読なしの `useSyncExternalStore` を使っている。また、読まれたプロパティの追跡 (`trackResult` と `publishTracked`) と `select` のメモ化はコンポーネントごとの `Slot` が持ち、未参照プロパティだけの変化では再描画しない。楽観的更新は `useOptimistic` と `QueryClient` の `hold` / `release` / `held` で構成している。

## 移行で変わる範囲と残る範囲

Concurrent Stores へ移行するときに書き換えるのは React 層の購読と配送 (`src/react/use-base-query.ts`) で、キャッシュ本体の状態機械と `urgent` / transition の通知分離はそのまま維持できる。

移行によって削除または簡素化を見込めるのは次の 3 点。

- コンポーネントごとの `useState` 複製と、`useEffect` (`subscribe`) での購読および描画から購読までの差分補正
- `usePresent` の購読なし `useSyncExternalStore` (ストア自体が transition 中の一貫性を保てる場合)
- Action 実行中に transition の外でマウントした `useQuery` と既存コンポーネントの間で表示が食い違う問題 (`SPEC.md`「キャッシュの変更の届け方」の tearing の記述)

一方、`useOptimistic` による楽観的更新、Suspense による初回取得と `use` の呼び出し、1 秒の規則 (`MIN_SUSPENSE_TIME_MS`)、`select` と構造共有 (`replaceEqualDeep`) はクエリの仕様として引き続き残る。

## React 側の進捗 (2026年12月時点)

2026年12月時点で Concurrent Stores は安定版に収録されておらず、RFC も確定していない。一方で React リポジトリに実験実装の PR ([react/react#38728](https://github.com/react/react/pull/38728)、`[React] Add experimental createStore and use(store)`、2026年12月11日作成、`#38706` と `#38698` の上に積まれた変更) が開かれ、`enableStore` フラグ裏で次の設計が試されている。

ストアは `unstable_createStore(initialValue, reducer?)` で作り、`use(store)` で値を読んで購読する。`use(store)` は条件分岐の中で呼べるため、実行されなかった分岐のストアには購読されない。更新は `store.update(nextValue)` を使い、既定は transition で、DOM を同期更新する必要があるときだけ `flushSync(() => store.update(...))` で包む。reducer を渡した場合は `update` の中で同期的に次の値を計算する。

セレクタ API は意図的に提供されていない。React が購読を扱い、React Compiler がコンポーネント内の計算をメモ化する前提になっており、細かい購読単位が欲しい場合はストア自体を分割または入れ子にする。また `flushSync` は同じストアへの保留中の書き込みとその関連更新 (companion updates) も含めてフラッシュする (PR `#38728` コミット `59fd5cd`)。

制限事項として、現時点の実装では 1 つのストアを同時に使えるのは 1 つの React root に限られる。SSR (Fizz) では初期値を描画してハイドレーションにも使い、ハイドレーションが suspend した場合は、同じストアを読む箇所の整合性を保つためストアの transition が待機できる。Server Components での読み取りと Flight 経由の受け渡しは拒否される。

## 移行時に確認する条件

安定版 API が確定した段階で、現行の仕様 (`SPEC.md`) を崩さずに移行できるかを次の 4 点で確認する。

### 1. `isFetching: true` と保留中の `settled` の分離

現行仕様では Action 実行中に再取得が始まったとき、`isFetching: true` だけを画面へすぐ出し、取得結果や他の保留中のデータ変更は Action が終わるまで保留する。PR `#38728` のように `flushSync` が同じストア内の保留中の書き込みもまとめてフラッシュする仕様のままなら、`settled` と `fetch` (または `isFetching`) を 1 つのストアに入れられない。

移行時は、`settled` 用ストアと `isFetching` 用ストアに分ける構成をとるか、安定版 API に「保留中の transition を巻き込まない非 transition 更新」が用意されていれば 1 ストア構成を再検討するかを選ぶ。ストアを分ける構成なら、`use(store)` の条件付き購読と組み合わせて未参照プロパティの購読回避もストア単位で扱える可能性がある。

### 2. `flushSync` の制約と通知タイミング

現在の urgent レーンは `startTransition` の外での通常の `setState` であり、`useEffect` (`subscribe`) や `useLayoutEffect` (`publish`)、microtask (`notify`) のいずれからも呼べる。描画から購読までの間に `useLayoutEffect` で `clear()` が走るケースも `tests/react/delivery.test.tsx` で検証している。

一方、`flushSync` はレンダリング中やライフサイクル内から呼べない。`notify` は次の microtask で配送されるため同期呼び出しの多くは避けられるが、安定版 API に `flushSync` 以外の非 transition 更新があるか、`flushSync` を呼べる位置に制約が残るかを確認する。

### 3. 複数 root での `QueryClient` 共有

PR `#38728` の時点では 1 つのストアを同時に使えるのは 1 つの root に限られる。1 つの `QueryClient` を複数 root で共有するケース (`tests/react/delivery.test.tsx` の複数 root テスト) を現行どおり維持するには、安定版で複数 root 共有が対応されるかを確認する。未対応のまま移行する場合は、root ごとにストアを分ける層が要る。

### 4. プロパティ単位の購読と `select`

PR `#38728` はセレクタを持たず、ストア分割と `use(store)` の条件分岐購読、さらに React Compiler によるメモ化を前提としている。`@nkfr26/query` は React Compiler を使わないアプリでも同じに動く方針 (`SPEC.md` 冒頭) をとっているため、移行後も次の 2 点を保てるか確かめる。

- `isFetching` を読まないコンポーネントが取得開始で再描画しないこと (getter の中で `use(store)` を呼ぶ構成が React のフック規則や React Compiler と両立するかも含めて検証する)
- `select` の結果が構造共有で等しいときに不要な再描画を起こさないこと

## 関連ファイル

- 仕様: `SPEC.md` (「キャッシュの変更の届け方」)
- 不変条件: `INVARIANTS.md` (N1、U1〜U4)
- コア通知: `src/core/query.ts`、`src/core/query-client.ts`、`src/core/notify.ts`
- React 配送層: `src/react/use-base-query.ts`
- 配送テスト: `tests/react/delivery.oracle.test.tsx`、`tests/react/delivery.property.test.tsx`、`tests/react/delivery.test.tsx`
