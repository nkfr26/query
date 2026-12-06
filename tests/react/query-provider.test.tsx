import { setTimeout as sleep } from "node:timers/promises";

import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { QueryProvider, useQueryClient } from "../../src/index.ts";
import type { QueryClient } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { mount } from "../support/mount.tsx";

function ClientProbe({ seen }: { readonly seen: QueryClient[] }) {
  seen.push(useQueryClient());

  return null;
}

describe(QueryProvider, () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls a client function once per function in a browser", async () => {
    const makeClient = vi.fn<() => QueryClient>(createTestClient);
    const seen: QueryClient[] = [];

    mount(
      <QueryProvider client={makeClient}>
        <ClientProbe seen={seen} />
      </QueryProvider>
    );
    mount(
      <QueryProvider client={makeClient}>
        <ClientProbe seen={seen} />
      </QueryProvider>
    );
    await sleep(20);

    expect(makeClient).toHaveBeenCalledOnce();
    expect(new Set(seen).size).toBe(1);
  });

  it("calls a client function on every render on the server", () => {
    vi.stubGlobal("window", undefined);
    const makeClient = vi.fn<() => QueryClient>(createTestClient);
    const seen: QueryClient[] = [];

    const page = (
      <QueryProvider client={makeClient}>
        <ClientProbe seen={seen} />
      </QueryProvider>
    );

    renderToString(page);
    renderToString(page);

    expect(makeClient).toHaveBeenCalledTimes(2);
    expect(new Set(seen).size).toBe(2);
  });

  it("passes a client instance through as is", async () => {
    const client = createTestClient();
    const seen: QueryClient[] = [];

    mount(
      <QueryProvider client={client}>
        <ClientProbe seen={seen} />
      </QueryProvider>
    );
    await sleep(20);

    expect(seen[0]).toBe(client);
  });

  it("makes useQueryClient throw outside a QueryProvider", () => {
    expect(() => {
      return renderToString(<ClientProbe seen={[]} />);
    }).toThrow("useQueryClient must be used inside a QueryProvider");
  });
});
