import type { QueryClient } from "./client.ts";
import { trackHtml } from "./html-position.ts";
import { dehydrate, hydrate } from "./hydration.ts";
import type { DehydratedEntry } from "./hydration.ts";

type Batch = readonly DehydratedEntry[];

interface Receiver {
  readonly push: (batch: Batch) => void;
}

interface Inbox {
  __nkfr26_query?: Batch[] | Receiver;
}

function isQueue(value: Batch[] | Receiver | undefined): value is Batch[] {
  return Array.isArray(value);
}

export interface InjectQueryDataOptions {
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the serializer receives entries whose data has any type
  readonly serialize?: (value: unknown) => string;
  readonly nonce?: string;
}

// React writes each flush as chunks in one macrotask, so a macrotask with no chunk ends a flush.
type Phase =
  | { readonly kind: "shell"; readonly chunks: Uint8Array[] }
  | { readonly kind: "inFlush" }
  | { readonly kind: "betweenFlushes" };

// `<` in the data could close the script element.
function toJavaScript(batch: Batch): string {
  return JSON.stringify(batch).replaceAll("<", "\\u003c");
}

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(
    chunks.reduce((length, chunk) => {
      return length + chunk.length;
    }, 0)
  );

  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }

  return bytes;
}

function enqueueAround(
  controller: TransformStreamDefaultController<Uint8Array>,
  bytes: Uint8Array,
  at: number,
  script: Uint8Array | undefined
) {
  for (const part of [bytes.subarray(0, at), script, bytes.subarray(at)]) {
    if (part !== undefined && part.length > 0) {
      controller.enqueue(part);
    }
  }
}

export function injectQueryData(
  client: QueryClient,
  { serialize, nonce }: InjectQueryDataOptions = {}
): TransformStream<Uint8Array, Uint8Array> {
  const encoder = new TextEncoder();
  const toScript = serialize ?? toJavaScript;
  const html = trackHtml();
  const sent = new Map<string, number>();

  const nonceAttribute =
    nonce === undefined
      ? ""
      : ` nonce="${nonce.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"`;

  let phase: Phase = { kind: "shell", chunks: [] };
  let timer: ReturnType<typeof setTimeout> | undefined;

  function takeScript(): Uint8Array | undefined {
    const batch = dehydrate(client).filter(({ key, updatedAt }) => {
      return sent.get(key) !== updatedAt;
    });

    if (batch.length === 0) {
      return undefined;
    }

    for (const { key, updatedAt } of batch) {
      sent.set(key, updatedAt);
    }

    return encoder.encode(
      `<script${nonceAttribute}>(self.__nkfr26_query||=[]).push(${toScript(batch)});document.currentScript.remove()</script>`
    );
  }

  function emitShell(
    controller: TransformStreamDefaultController<Uint8Array>,
    chunks: Uint8Array[]
  ) {
    const bytes = concat(chunks);
    html.read(bytes, 0);
    enqueueAround(controller, bytes, html.headCloseOffset() ?? 0, takeScript());
  }

  // TypeScript's Transformer lacks `cancel`, which stops the timer when the response is cancelled.
  const transformer: Transformer<Uint8Array, Uint8Array> & { readonly cancel: () => void } = {
    transform(chunk, controller) {
      clearTimeout(timer);

      if (phase.kind === "shell") {
        const { chunks } = phase;
        chunks.push(chunk);

        timer = setTimeout(() => {
          try {
            emitShell(controller, chunks);
          } catch (error) {
            controller.error(error);
          }

          phase = { kind: "betweenFlushes" };
        }, 0);

        return;
      }

      if (phase.kind === "inFlush") {
        html.read(chunk, 0);
        controller.enqueue(chunk);
      } else {
        const at = html.toSafePoint(chunk, 0);

        if (at === undefined) {
          controller.enqueue(chunk);
        } else {
          html.read(chunk, at);
          enqueueAround(controller, chunk, at, takeScript());
          phase = { kind: "inFlush" };
        }
      }

      timer = setTimeout(() => {
        phase = { kind: "betweenFlushes" };
      }, 0);
    },
    flush(controller) {
      clearTimeout(timer);

      if (phase.kind === "shell") {
        emitShell(controller, phase.chunks);
      }
    },
    cancel() {
      clearTimeout(timer);
    },
  };

  return new TransformStream(transformer);
}

export function receiveQueryData(client: QueryClient): void {
  // SAFETY: only the scripts that injectQueryData writes and this function set the property, and
  // they store either the queued batches or a receiver.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the global object is outside the type system
  const inbox = globalThis as Inbox;
  const queued = inbox.__nkfr26_query;

  if (isQueue(queued)) {
    for (const batch of queued) {
      hydrate(client, batch);
    }
  }

  const receiver: Receiver = {
    push: (batch) => {
      hydrate(client, batch);
    },
  };

  inbox.__nkfr26_query = receiver;
}
