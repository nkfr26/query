export const codeComments = {
  "with SSR, we usually want to set some default staleTime above 0 to avoid refetching immediately on the client":
    "SSR では、ブラウザがすぐに再取得しないように、ふつうは 0 より大きくする",
  "only show error toasts if we already have data in the cache which indicates a failed background update":
    "キャッシュにデータがあるとき、つまり裏での再取得が失敗したときだけトーストを出す",
  "rarely changes, so the automatic invalidation after mutations skips it":
    "ほとんど変わらないので、ミューテーション後の自動の invalidate の対象から外す",
  "an infinite query is one entry that is fetched page by page":
    "無限クエリは1つのエントリで、ページごとに取得する",
  "prefetch. swallow errors here, because usually they will fetch again in `useQuery`":
    "prefetch。ふつうは `useQuery` がもう一度取得するので、ここではエラーを無視する",
  "an entry gives `Todo | undefined`, and a definition gives `[entry, Todo][]`":
    "エントリを渡すと `Todo | undefined`、定義を渡すと `[entry, Todo][]` を返す",
  "the promise resolves once the refetch settles, and never rejects":
    "Promise は再取得が終わると resolve し、reject しない",
};
