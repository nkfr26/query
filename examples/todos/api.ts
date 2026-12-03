interface Options {
  searchParams?: Record<string, string>;
  signal?: AbortSignal;
}

export const api = {
  get: (url: string, { searchParams, signal }: Options = {}) => {
    return {
      json: async <T>(): Promise<T> => {
        const query = searchParams ? `?${new URLSearchParams(searchParams)}` : "";
        const response = await fetch(`/api/${url}${query}`, signal ? { signal } : {});

        if (!response.ok) {
          throw new Error(`${response.status} ${response.statusText}`);
        }

        const data: unknown = await response.json();

        // SAFETY: like ky's `.json<T>()`, the caller names the response type without checking it.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        return data as T;
      },
    };
  },
};
