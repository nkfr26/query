import type { QueryClient } from "./query-client.ts";
import {
  DATA_INVALIDATED,
  DATA_REMOVED,
  FETCH_NEXT_PAGE,
  FETCH_REFETCH,
  SETTLED_DATA,
} from "./query.ts";
import type { FetchTarget } from "./query.ts";
import { INTERNAL } from "./types.ts";
import type { InfiniteDefinitionInput, QueryBehavior, QueryContext, QueryEntry } from "./types.ts";

export interface InfiniteData<P, Param> {
  pages: P[];
  pageParams: Param[];
}

interface Pages<P, Param> {
  readonly lastPage: P;
  readonly allPages: P[];
  readonly lastPageParam: Param;
  readonly allPageParams: Param[];
}

interface InfiniteOptions<I, P, Param> {
  readonly fn: (input: I, context: QueryContext & { readonly pageParam: Param }) => P | Promise<P>;
  readonly initialPageParam: Param;
  readonly getNextPageParam: (pages: Pages<Awaited<P>, Param>) => Param | undefined | null;
  readonly staleTime?: number;
  readonly gcTime?: number;
}

function isPageParam<Param>(param: Param | undefined | null): param is Param {
  return param !== undefined && param !== null;
}

/* #__NO_SIDE_EFFECTS__ */
export function infinite<I, P, Param>({
  fn,
  initialPageParam,
  getNextPageParam,
  ...options
}: InfiniteOptions<I, P, Param>): InfiniteDefinitionInput<I, InfiniteData<Awaited<P>, Param>> {
  type Data = InfiniteData<Awaited<P>, Param>;

  function nextPageParam({ pages, pageParams }: Data): Param | undefined | null {
    const lastPage = pages.at(-1);

    return lastPage === undefined
      ? undefined
      : getNextPageParam({
          lastPage,
          allPages: pages,
          // SAFETY: pageParams holds the param of each page, so it is not empty when pages is not.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion
          lastPageParam: pageParams.at(-1) as Param,
          allPageParams: pageParams,
        });
  }

  async function fetchPage(input: I, context: QueryContext, data: Data, pageParam: Param) {
    context.signal.throwIfAborted();

    const page = await fn(input, { ...context, pageParam });

    if (page === undefined) {
      throw new Error("a page of an infinite query returned undefined");
    }

    return { pages: [...data.pages, page], pageParams: [...data.pageParams, pageParam] };
  }

  async function fetchAfter(
    input: I,
    context: QueryContext,
    data: Data,
    count: number
  ): Promise<Data> {
    const pageParam = nextPageParam(data);

    return count > 0 && isPageParam(pageParam)
      ? await fetchAfter(
          input,
          context,
          await fetchPage(input, context, data, pageParam),
          count - 1
        )
      : data;
  }

  async function fetchPages(
    input: I,
    context: QueryContext,
    data: Data | undefined,
    target: FetchTarget
  ): Promise<Data> {
    if (target === FETCH_NEXT_PAGE && data !== undefined) {
      return await fetchAfter(input, context, data, 1);
    }

    const first = await fetchPage(input, context, { pages: [], pageParams: [] }, initialPageParam);

    return await fetchAfter(input, context, first, (data?.pages.length ?? 1) - 1);
  }

  function hasNextPage(data: Data): boolean {
    return isPageParam(nextPageParam(data));
  }

  async function fetchNextPage(
    client: QueryClient,
    entry: QueryEntry<Data, I>,
    clears = client[INTERNAL].clears_()
  ): Promise<void> {
    const { read_, fetch_ } = client[INTERNAL];
    const { settled_, fetch_: running } = read_(entry);

    if (
      client[INTERNAL].clears_() !== clears ||
      (running === undefined &&
        (settled_.kind_ !== SETTLED_DATA ||
          settled_.dataStatus_ === DATA_REMOVED ||
          !hasNextPage(settled_.data_)))
    ) {
      return;
    }

    const refetchFirst =
      settled_.kind_ === SETTLED_DATA && settled_.dataStatus_ === DATA_INVALIDATED;

    const started = fetch_(entry, refetchFirst ? FETCH_REFETCH : FETCH_NEXT_PAGE);
    const failure = await started.promise_;

    if (
      failure === undefined &&
      (started.abortController_.signal.aborted || started.target_ === FETCH_REFETCH)
    ) {
      await fetchNextPage(client, entry, clears);
    }
  }

  const behavior: QueryBehavior<Data, I> = {
    fetch_: fetchPages,
    hasNextPage_: hasNextPage,
    fetchNextPage_: fetchNextPage,
  };

  return { ...options, [INTERNAL]: behavior };
}
