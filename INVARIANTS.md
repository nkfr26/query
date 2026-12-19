# 不変条件

コードが暗黙に前提にしている性質を並べ、それぞれを証明したか、反例を見つけたかを記録する。

## 確かめ方

- 証明: 性質を壊しうる操作をすべて挙げ、どの操作の後でも性質が保たれることを示す。定理証明系は使っていない、紙の上の帰納法である
- 検査: fast-check のプロパティテストで、ランダムな入力と操作列に対して性質を確かめる。HTML は parse5 (WHATWG の構文解析の実装) を正解として照合する。検査は証明ではない。キャッシュの状態機械、無限スクロール、HTML の照合のテストは、性質を壊すバグを入れると落ちることを確かめてある
- 反例: 性質が成り立たない入力

範囲は、アプリが SPEC.md どおりに使う場合とする。例えば `input` は JSON にできる値、HTML は React が書くもの (タグが閉じていて、テキストと属性値がエスケープされている) に限る。範囲の外の反例は最後の節にまとめる。

## 一覧

| ID | 性質 | 結果 | 確かめた場所 |
| --- | --- | --- | --- |
| C1 | 1つのキーは、キャッシュの記録と受け取ったまま読まれていないデータの両方に同時には入らない | 証明 | `tests/core/query-client-model.property.test.ts` |
| C2 | 表示中か取得中のエントリは GC されない | 証明 | 同上 |
| C3 | 表示中のエントリのデータを消すのは `clear()` だけ | 証明 | 同上 |
| C4 | キャッシュに入る取得の結果は、そのエントリの最新の取得のものだけ | 証明 | `tests/core/query-client.property.test.ts` |
| C5 | `clear()` の前に始まった取得とミューテーションは、`clear()` の後のキャッシュを変えない | 証明 | `tests/core/query-client-model.property.test.ts`、`tests/core/infinite.property.test.ts` |
| C6 | invalidate したデータは、新しいデータが書かれるか `remove` されるまで古いとみなす | 証明 | `tests/core/query-client.property.test.ts` |
| C7 | invalidate は範囲の中の記録を `remove` したものを除いて古くし、範囲の外の記録を変えない。受け取ったまま読まれていないデータは、範囲によらずすべて古くする | 証明 | `tests/core/query-client-model.property.test.ts` |
| C8 | 定義を渡した `get` と `set` は、キャッシュの記録にあるその定義のデータをすべて扱う。受け取ったまま読まれていないデータは、`get` は返さず、`set` は古くする | 証明 | `tests/core/query-client-model.property.test.ts` |
| C9 | `client.invalidate()` の promise は reject しない | 証明 | `tests/core/query-client.test.ts` |
| C10 | 置き換えられた取得を待つ側は、最後の取得の結果を受け取る | 証明 | `tests/core/query-client.property.test.ts` |
| C11 | GC のタイマーの遅延は、`remove` した記録では 0、それ以外では 1000 以上 2^31 - 1 以下 | 証明 | `tests/core/query-client.property.test.ts`、`tests/core/query-client.test.ts` |
| C12 | `queries.onError` が throw しても、取得の結果は変わらず、エラーは `reportGlobalError()` で報告される | 証明 | `tests/core/query-client.test.ts` |
| C13 | `remove` したエントリは、消えるか書かれるまで取得を始めない | 証明 | `tests/core/query-client-model.property.test.ts`、`tests/core/infinite.test.ts` |
| C14 | `client.query()` が解決した時点で、エントリはキャッシュの記録にあり、データを持つ | 証明 | `tests/core/query-client-model.property.test.ts`、`tests/core/query-client.test.ts` |
| N1 | 通知は次の microtask で、通知先ごとに1回、最初に通知した順に届き、どれかが急ぎなら急ぎになる | 証明 | `tests/core/notify.property.test.ts` |
| N2 | データ経路は、データが参照として変わったとき、データのない状態で取得に失敗したとき、または `clear()` のときだけ通知し、取得の開始・終了やデータ保持中の再取得失敗では通知しない | 証明 | `tests/react/delivery.oracle.test.tsx`、`tests/core/query-client.test.ts` |
| R1 | エントリは時間がたつと古くなり、新しく戻らない。結果の時刻から1秒の間は、invalidate されていなければ古くない。`remove` したデータは古くならない | 証明 | `tests/core/query.property.test.ts` |
| K1 | キーから名前空間、定義の名前、`input` を復元できる。違うエントリは違うキーになる | JSON にできる `input` について証明 | `tests/core/utils.property.test.ts` |
| K2 | キーはオブジェクトのプロパティの順序によらない | 証明 | 同上 |
| S1 | 構造共有の結果は新しいデータと等しい (プロトタイプも含む) | 証明 | `tests/core/utils.property.test.ts` |
| S2 | 構造共有は、入れ子 500 段までの新しいデータと等しい部分に前のオブジェクトをそのまま使う | JSON のデータについて証明 | 同上 |
| S3 | 開発中は、キャッシュのデータの入れ子 500 段までの普通のオブジェクトと配列がすべて凍結されている | アプリが浅く凍結して渡したオブジェクトを除き証明 | `tests/core/freeze.test.ts`、`tests/core/utils.test.ts` |
| F1 | 無限スクロールのページは、invalidate か `clear()` の前と後で混ざらない | 検査 | `tests/core/infinite.property.test.ts` |
| F2 | `fetchNextPage` は有限回の取得で終わり、失敗した再取得を繰り返さない | 検査 | 同上 |
| M1 | ミューテーションの結果は、`fn` の結果と `toError` だけで決まる | 証明 | `tests/core/define-mutation.property.test.ts` |
| H1 | 差し込んでよいと判断した位置に入れた `<script>` は、ブラウザで実行され、残りの HTML の解析結果を変えない | 検査 | `tests/core/html-position.property.test.ts` |
| H2 | `injectQueryData` の出力から差し込んだ `<script>` を除くと、入力とバイト単位で一致する | 証明 | `tests/core/ssr-transfer.property.test.ts` |
| H3 | `injectQueryData` は同じエントリの同じデータを二度送らない | 証明 | 同上 |
| H4 | レスポンスを取り消した後、タイマーを残さず、例外をライブラリの外に出さない | 検査 | 同上 |
| U1 | throw する楽観的な updater は、描画の回数によらず1回だけ報告される | 検査 | `tests/react/optimistic.oracle.test.tsx` |
| U2 | `clear()` でデータが消えた部品は、Action の間も描画のたびに最新のキャッシュを読み、Action が終わると最新のキャッシュを表示する | 検査 | `tests/react/delivery.property.test.tsx` |
| U3 | Action の実行中にマウントした `useQuery` は、描画から購読までの間に起きた `clear()` をすぐに反映し、データの変更を Action が終わってから反映する | 検査 | `tests/react/delivery.oracle.test.tsx`、`tests/react/delivery.test.tsx` |
| U4 | `useIsFetching` は範囲内の取得開始と `clear()` をすぐに反映し、通常の取得終了を Action の完了と合わせて反映する。受動的であり、取得の開始や GC の抑止を行わない | 検査 | `tests/react/delivery.oracle.test.tsx`、`tests/react/delivery.test.tsx` |
| T1 | `useQueries` の各結果の型は、エントリの種類で決まる | 型で検査 (3件までの全組み合わせ) | `tests/react/use-queries.property.test.ts` |
| T2 | クエリの定義に書けるオプションは `fn`、`staleTime`、`gcTime` だけ | 型で検査 (他のライブラリのオプション名など45個) | `tests/core/define-queries.property.test.ts` |

## 証明

### C1 キーの重複

キャッシュの記録 (`queries`) に入れるのは `add` だけで、呼ぶのは `takeHydrationValue` と `build` の2か所。`takeHydrationValue` は受け取ったデータ (`received`) から消してから入れる。`build` は先に `findAll(entry)` を呼び、そこで `takeHydrationValue` を試すので、受け取ったデータにキーがあれば `add` には進まない。`received` に入れるのは `hydrate` だけで、記録がないキーに限る。`clear()` は `received` を空にする。どの操作の後も、2つの表のキーは重ならない。

### C2 GC と表示中のエントリ

記録を消すタイマーは `scheduleGc` だけが仕掛け、仕掛けるのはデータ観測者 (`query.observers`) がいなくて取得中でもないときだけ。データ観測を始める `observe` と取得を始める `startFetch` はどちらもタイマーを止める。`useIsFetching` の受動的な購読 (`observeFetching`) は記録のデータ観測者に入らず、タイマーも止めない。`scheduleGc` は仕掛ける前に古いタイマーを止めるので、1つの記録にタイマーは高々1つ。`remove` がタイマーを使わずに記録を消すのも、データ観測者がいないときだけ。記録を消して作り直すのは GC (タイマーはすでに動いた)、`remove` と `clear()` (どちらも消す記録のタイマーを止める) の後だけなので、古いタイマーが新しい記録を消すこともない。

### C3 表示中のデータ

データを持つ記録の `settled` をデータのない状態にするのは `clear()` だけ。取得の失敗は `{ ...current, error }` でデータを残し、`set` に `undefined` を渡しても書かず、`remove` は観測者がいればデータを残して `removed` を付け、いなければ記録ごと消す。GC は C2 により表示中の記録を消さない。

### C4 古い取得の結果

`run` は取得が終わったとき、`query.fetch` が自分でなければ何もしない。別の取得が始まると (`startFetch`)、または `set` や `clear()` が中断すると (`cancel`)、`query.fetch` は入れ替わるか `null` になる。したがって、置き換えられた取得の結果はキャッシュに入らない。

### C5 `clear()` の後

- 取得: `clear()` はすべての記録の取得を中断するので、C4 により結果は入らない。`fn` の中の `context.client.set` は取得を始めた時点の `lifetime` が中断されていれば書かない
- `client.query()`: 待った後に `signal.throwIfAborted()` で reject する
- ミューテーション: `fn` が終わった後に `clears()` を比べ、同じなら同期のまま `updates` と invalidate を行う。比べてから書くまでの間に `clear()` は割り込めない
- `fetchNextPage`: 再帰のたびに `clears()` を比べる

### C6 invalidate の印

invalidate は `settled` に `invalidated: true` を付ける。印を消すのは新しい `settled` を作る `setData` と、`clear()` (データごと消す)、`remove` (印の代わりに `removed` を付ける) だけ。取得の失敗は `{ ...current, error }` で印を残す。`client.query()` と `isStaleByTime` は印のあるデータを古いとみなす。

### C7、C8 受け取ったまま読まれていないデータ

invalidate (`invalidateQueries`) と、定義を渡した `set` は、`hydration` フックの `invalidate_` で受け取ったデータのすべてに印を付ける。`get` と `set` が記録を集める `findAll` は、定義を渡されると `queries` だけを見るので、受け取ったデータを返さない。エントリを渡されたときは `takeHydrationValue` で記録に移してから扱う。範囲の中の記録でも、`removed` の付いたものは `invalidateQueries` が分類の前に飛ばすので、印を付けない。範囲の外の記録は分類の関数に渡らない。

### C9 `invalidate()` の promise

返す promise は `invalidateQueries` が返す取得の promise をすべて `Promise.all` で待ち、それらが解決すると解決する。取得の promise を解決するのは、取得の終わり (`finally`)、中断 (`cancel` の listener)、置き換え (新しい取得の promise を渡す) だけで、どれも reject しない。`predicate` は `attempt()` で呼ぶ。throw したら `reportGlobalError()` に渡し、そのエントリを範囲に含めるので、reject の原因にならない。`reportGlobalError()` 自身が throw するのは、Node で `uncaughtException` の listener が throw したときだけ。

### C10 置き換えられた取得

`startFetch` は古い取得の promise を、新しい取得の promise で解決する。promise は一度解決先が決まると変わらないので、古い取得の中断で `resolve(undefined)` が呼ばれても無視される。置き換えが何回続いても、最初の promise は最後の取得が終わるまで待つ。

### C11 GC の遅延

`scheduleGc` は `removed` の付いた記録では 0 を、それ以外では `gcDelay(time)` を遅延にする。`gcDelay(time)` は `Infinity` なら `undefined`、それ以外は `min(max(1000, time || 0), 2^31 - 1)`。`NaN` は `|| 0` で 0 になるので、`max` で 1000 以上、`min` で 2^31 - 1 以下になる。遅延が 0 でも、観測を始める `observe` は同期的にタイマーを止めるので、観測をやめてすぐに観測し直した記録は消えない。

### C12 `queries.onError` の例外

`run` は `queries.onError` を `attempt()` で呼び、throw したら `reportGlobalError()` に渡す。キャッシュへの書き込み、通知、GC のタイマーは、`onError` を呼ぶ前に済んでいる。

### C13 `remove` したエントリの取得

`remove` は実行中の取得を中断してから `removed` を付ける。取得を始めるのは `startFetch` だけで、呼ぶ場所はどれも `removed` の付いた記録では呼ばない。

- `invalidateQueries`: `removed` の付いた記録を飛ばす
- `client.query()`: `removed` の付いたデータは取得せずに返す
- `refetchStale`: `isStaleByTime` が真の記録だけを取得する。`isStaleByTime` は `removed` の付いたデータでは偽を返す
- 内部の `fetch`: 呼ぶのは `useQuery` と `fetchNextPage` だけ。`useQuery` は描画のときはデータのないエントリだけを、観測を始めたときは `isStaleByTime` が真のエントリだけを取得する。`fetchNextPage` は `removed` の付いたデータでは何もしない

`removed` を外すのは、新しい `settled` を作る `setData` と `hydrate` (どちらも書き込み) と、データごと消す `clear()` だけ。記録が消えるのは GC、`remove` (観測者がいないとき)、`clear()` だけ。

### C14 `client.query()` の解決

`client.query()` (`fetchQuery`) が解決するのは次の2か所だけで、どちらも解決する時点の記録のデータを返す。

- 取得せずに返すのは、`build` で記録を `queries` から取り出すか作った直後に、その記録の `settled` がデータを持ち、`removed` が付いているか新しいときだけ。間に `await` がないので、記録は `queries` にある
- 取得を待った後に返すのは、`clear()` で中断されておらず (`signal.throwIfAborted()`)、記録が `queries` に残っていて、`settled` が待つ前の値と違い、空でもエラーを持つ値でもないときだけ。`settled` は `data`、`failed`、`empty` のどれかで、`failed` はエラーを持つので、残るのはデータを持つ値だけ

記録が `queries` から消えるのは GC、`remove`、`clear()` だけ (C13)。取得中の記録は GC されず (C2)、`clear()` の後は `signal.throwIfAborted()` で reject する。待っている間に `remove` が記録を消した場合も、記録が `queries` に残っていないので reject する。

### N1 通知

最初の通知が `Map` を作って microtask を予約し、同じ microtask の間の通知は同じ `Map` に入る。`Map` は通知先 (データ経路では記録、取得状態経路では `FetchingObserver`) ごとに1つで、最初に入れた順に回り、急ぎかどうかは論理和で上書きする。配る前に `pending` を戻すので、配っている間の通知は次の microtask に入る。

### N2 データ経路の通知条件

データ経路 (`notifyData`) を呼ぶのは `setData`、`hydrate` (既存の記録を更新するとき)、`run` (データのない記録の取得が失敗したとき)、`clear()` の4か所だけ。`setData` と `hydrate` は前のデータがないか `!Object.is(previous, next)` のときだけ `notifyData(query, false)` を呼び、`run` は失敗時にデータを持たないとき (`current.kind_ !== SETTLED_DATA`) だけ `notifyData(query, false)` を呼ぶ。`clear()` はデータを空にして `notifyData(query, true)` を呼ぶ。`startFetch`、`run` の失敗 (データをすでに持つ記録)、`remove` は `notifyData` を呼ばず、取得状態の変化があるときだけ取得状態経路 (`src/core/fetching.ts`) を呼ぶ。

### R1 古さ

`isStaleByTime` は `removed` の付いたデータでは時刻によらず偽を返す。それ以外で時刻に依存する式は `Date.now() - at >= c` の形だけで、`Date.now()` について単調。`c` は失敗なら 1000、データなら `max(1000, staleTime || 0)` なので、結果の時刻から1秒の間は、印 (`invalidated`) がなければ偽になる。`staleTime` が `NaN` でも、`|| 0` で 0 になる。

### K1、K2 キー

キーは `JSON.stringify([namespace, name, input])` (`input` が `undefined` なら3つ目を省く) で、普通のオブジェクトはキーを並べ替えて書く。JSON の配列なので、名前空間と定義の名前の文字列は区切りと混ざらない。JSON にできる値なら `JSON.parse` で元に戻るので、違う値は違うキーになる。並べ替えにより、プロパティの順序は結果に残らない。

### S1、S2 構造共有

前の値と新しい値の木の深さで帰納する。葉と、配列か普通のオブジェクトでない値では、新しい値をそのまま返す。配列と普通のオブジェクトでは、子をそれぞれ共有し、子がすべて前の子と同じで、キーの集まりも同じなら前の値を返し、そうでなければ新しい入れ物を作る。帰納法の仮定から、子は新しい子と等しく、等しい部分は前のものなので、親も同じ性質を持つ。入れ子が 500 段を超えた値は比べずに新しい値をそのまま返すので、S1 はそこでも成り立ち、S2 は 500 段までで成り立つ。

この議論は前の値の子を、前の値が自分で持つプロパティに限ることを前提にする。キーが `__proto__` のように前の値が持たない名前だと、そのまま読めばプロトタイプに届くため、`Object.hasOwn` で確かめてから読む。

### S3 開発中の凍結

キャッシュにデータを入れるのは `setData` と `hydrate` の2か所だけで、どちらも `replaceEqualDeep()` の結果を `freezeInDevelopment()` に通してから入れる。`deepFreeze` は普通のオブジェクトと配列を入れ子 500 段まで中までたどって凍結し、すでに凍結したものはたどらない。`deepFreeze` が凍結したオブジェクトの中は 500 段までなら凍結したときにたどってある。構造共有で使い回した部分は前に入れたときに同じ深さで凍結してある。構造共有は前の値の同じ位置にあるオブジェクトだけを使い回すので、深さは変わらない。ただし、アプリが浅く凍結して渡したオブジェクトは、中をたどらない。

### M1 ミューテーションの結果

`fn` が成功すれば、結果はそのデータになる。失敗すれば、定義の `toError`、クライアントの `toError`、既定の変換の順に、最初にあるものが値を決め、アプリの `toError` が throw したときだけ `fn` のエラーで reject する。既定の変換は `Error` ならそのまま返し、オブジェクトなら `String()` を呼ばずに `cause` にだけ入れ、プリミティブなら `String()` の結果をメッセージにする。プリミティブの `String()` は例外を投げないので (Symbol も文字列になる)、既定の変換は throw しない。

### H2、H3 データの差し込み

`enqueueAround` は受け取ったチャンクを位置で2つに分け、間に `<script>` を挟むだけで、チャンクのバイトを変えも捨てもしない。どのチャンクも、シェル、書き出しの途中、書き出しの区切りの3つの経路のどれかでそのまま出力する。送ったエントリは `sent` にキーと `at` を記録し、次からは記録と違うものだけを送る。

## 反例

### 範囲の外

parse5 との照合で、次の HTML には今も反例がある。最後の1つのほかは、React が書かない HTML である。

- `frameset` の中の位置
- 開いていない `svg` や `math` の閉じタグ (`<math></svg>`) と、svg の中に直接置いた `div` などの HTML の要素 (ブラウザは svg を抜ける)
- `--!>` で閉じるコメント
- `<!--` と `<script` を含む script の中身。ブラウザは最初の `</script>` で script を閉じない
- `encoding` が `text/html` の math の `annotation-xml`
- `<html>` の開始タグのない文書 (doctype の後にすぐ `<head>`)。文書かどうかは最初のタグが `html` かどうかで決め、doctype は見ない
- `noscript` の中の `noscript`。HTML の仕様はこの入れ子を禁じているが、React は警告せずに書く。ブラウザは外側の `noscript` を内側の閉じタグで終えるので、残った閉じタグに `svg` や `math` の閉じタグがあると、svg や math の中かどうかの判定が食い違う
