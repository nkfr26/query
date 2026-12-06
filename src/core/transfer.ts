import { trackHtml } from "./html-position.ts";
import { dehydrate, hydrate } from "./hydration.ts";
import type { DehydratedState } from "./hydration.ts";
import type { QueryClient } from "./query-client.ts";

interface Receiver {
  readonly push: (dehydratedState: DehydratedState) => void;
}

export const INBOX = "__nkfr26_query";

interface Inbox {
  [INBOX]?: DehydratedState[] | Receiver;
}

function isQueue(value: DehydratedState[] | Receiver | undefined): value is DehydratedState[] {
  return Array.isArray(value);
}

export interface InjectQueryDataOptions {
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- the serializer receives entries whose data has any type
  readonly serialize?: (value: unknown) => string;
  readonly nonce?: string;
}

// React writes each flush as chunks in one macrotask, so a macrotask with no chunk ends a flush.
type ApplicationPhase =
  | { readonly kind: "shell"; readonly chunks: Uint8Array[] }
  | { readonly kind: "inFlush" }
  | { readonly kind: "betweenFlushes" };

// `<` in the data could close the script element.
function htmlEscapeJsonString(json: string): string {
  return json.replaceAll("<", "\\u003c");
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
  const html = trackHtml();
  const sent = new Map<string, number>();

  const toScript =
    serialize ??
    ((dehydratedState: DehydratedState) => {
      return htmlEscapeJsonString(JSON.stringify(dehydratedState));
    });

  const nonceAttribute =
    nonce === undefined
      ? ""
      : ` nonce="${nonce.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"`;

  let applicationPhase: ApplicationPhase = { kind: "shell", chunks: [] };
  let timer: ReturnType<typeof setTimeout> | undefined;

  function takeScript(): Uint8Array | undefined {
    const dehydratedState = dehydrate(client).filter(({ key, at }) => {
      return sent.get(key) !== at;
    });

    if (dehydratedState.length === 0) {
      return undefined;
    }

    for (const { key, at } of dehydratedState) {
      sent.set(key, at);
    }

    return encoder.encode(
      `<script${nonceAttribute}>(self.${INBOX}||=[]).push(${toScript(dehydratedState)});document.currentScript.remove()</script>`
    );
  }

  function emitShell(
    controller: TransformStreamDefaultController<Uint8Array>,
    chunks: Uint8Array[]
  ) {
    const bytes = concat(chunks);
    html.read(bytes, 0);
    const at = html.headCloseOffset() ?? html.firstSafeOffset();

    if (at === undefined) {
      controller.enqueue(bytes);
    } else {
      enqueueAround(controller, bytes, at, takeScript());
    }
  }

  // TypeScript's Transformer lacks `cancel`, which stops the timer when the response is cancelled.
  const transformer: Transformer<Uint8Array, Uint8Array> & { readonly cancel: () => void } = {
    transform(chunk, controller) {
      clearTimeout(timer);

      if (applicationPhase.kind === "shell") {
        const { chunks } = applicationPhase;
        chunks.push(chunk);

        timer = setTimeout(() => {
          try {
            emitShell(controller, chunks);
          } catch (error) {
            controller.error(error);
          }

          applicationPhase = { kind: "betweenFlushes" };
        }, 0);

        return;
      }

      if (applicationPhase.kind === "inFlush") {
        html.read(chunk, 0);
        controller.enqueue(chunk);
      } else {
        const at = html.toSafePoint(chunk, 0);

        if (at === undefined) {
          controller.enqueue(chunk);
        } else {
          html.read(chunk, at);
          enqueueAround(controller, chunk, at, takeScript());
          applicationPhase = { kind: "inFlush" };
        }
      }

      timer = setTimeout(() => {
        applicationPhase = { kind: "betweenFlushes" };
      }, 0);
    },
    flush(controller) {
      clearTimeout(timer);

      if (applicationPhase.kind === "shell") {
        emitShell(controller, applicationPhase.chunks);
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
  // they store either the queued data or a receiver.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the global object is outside the type system
  const inbox = globalThis as Inbox;
  const winStream = inbox[INBOX];

  if (isQueue(winStream)) {
    for (const dehydratedState of winStream) {
      hydrate(client, dehydratedState);
    }
  }

  const receiver: Receiver = {
    push: (dehydratedState) => {
      hydrate(client, dehydratedState);
    },
  };

  inbox[INBOX] = receiver;
}
