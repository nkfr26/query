# <img src="docs/public/favicon.svg" alt="" width="32" align="absmiddle"> @nkfr26/query

> [!WARNING]
> @nkfr26/query is experimental. Its API may change in future releases.

A data fetching library for [Async React](https://github.com/reactwg/async-react). You show loading states with Suspense and call mutations in Actions. It supports React 19.3 and later.

- `useQuery` suspends, so `data` is never missing.
- You pass definitions, not string keys, to read and change the cache.
- A successful mutation invalidates every query by default.
- Optimistic values are shown on the screen and are not written to the cache.

## Documentation

The pages are in [`docs/content`](docs/content), in English and Japanese. To read them in a browser, run the site:

```sh
vp install
vp run docs:dev
```

It opens at `http://localhost:5173`, and the Japanese pages are under `/ja`.

[`examples/todos`](examples/todos) has the code that the documentation shows. The tests import it.

## Development

```sh
vp check
vp test
vp run tla
```

[AGENTS.md](AGENTS.md) says how to change the code.

## License

[MIT](LICENSE)
