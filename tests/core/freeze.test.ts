import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hydrate } from "../../src/core/hydration.ts";
import { ENTRY } from "../../src/core/types.ts";
import { defineQueries } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";

interface Todo {
  readonly id: number;
  readonly tags: string[];
  readonly due: Date;
}

function todo(id: number): Todo {
  return { id, tags: ["home"], due: new Date(0) };
}

function isDeeplyFrozen(value: Todo | undefined): boolean {
  return (
    value !== undefined &&
    Object.isFrozen(value) &&
    Object.isFrozen(value.tags) &&
    !Object.isFrozen(value.due)
  );
}

describe("cache data in development", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("freezes the plain objects and arrays that fn returns, set writes, and receiveQueryData receives", async () => {
    const todoQueries = defineQueries("todos", { detail: todo });
    const client = createTestClient();
    await client.query(todoQueries.detail(1));
    const written = todo(2);
    client.set(todoQueries.detail(2), written);
    hydrate(client, [
      { key: todoQueries.detail(3)[ENTRY].queryHash_, data: todo(3), at: Date.now() },
    ]);

    expect(
      [1, 2, 3].map((id) => {
        return isDeeplyFrozen(client.get(todoQueries.detail(id)));
      })
    ).toStrictEqual([true, true, true]);
    expect(() => {
      written.tags.push("work");
    }).toThrow(TypeError);
  });

  it("freezes nothing in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const todoQueries = defineQueries("todos", { detail: todo });
    const client = createTestClient();
    await client.query(todoQueries.detail(1));

    expect(Object.isFrozen(client.get(todoQueries.detail(1)))).toBeFalsy();
  });
});
