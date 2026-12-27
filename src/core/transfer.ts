import { trackHtml } from "./html-position.ts";
import { dehydrate, hydrate } from "./hydration.ts";
import type { DehydratedQuery, DehydratedState } from "./hydration.ts";
import type { QueryClient } from "./query-client.ts";
import { replaceEqualDeep } from "./utils.ts";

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
  readonly serialize?: (value: unknown) => string;
  readonly nonce?: string;
}

const PHASE_SHELL = 0;
const PHASE_IN_FLUSH = 1;

// React writes each flush as chunks in one macrotask, so a macrotask with no chunk ends a flush.
type ApplicationPhase =
  | { readonly kind_: typeof PHASE_SHELL; readonly chunks_: Uint8Array[] }
  | { readonly kind_: typeof PHASE_IN_FLUSH }
  | undefined;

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
  const sent = new Map<string, DehydratedQuery>();

  // JSON.parse, not an object literal: a literal's `"__proto__": value` sets the prototype.
  const toScript =
    serialize ??
    ((dehydratedState: DehydratedState) => {
      return `JSON.parse(${htmlEscapeJsonString(JSON.stringify(JSON.stringify(dehydratedState)))})`;
    });

  const nonceAttribute =
    nonce === undefined
      ? ""
      : ` nonce="${nonce.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"`;

  let applicationPhase: ApplicationPhase = { kind_: PHASE_SHELL, chunks_: [] };
  let timer: ReturnType<typeof setTimeout> | undefined;

  function takeScript(): Uint8Array | undefined {
    const dehydratedState = dehydrate(client).filter(({ key, data, at }) => {
      const last = sent.get(key);

      return last?.at !== at || !Object.is(replaceEqualDeep(last.data, data), last.data);
    });

    if (dehydratedState.length === 0) {
      return undefined;
    }

    for (const query of dehydratedState) {
      sent.set(query.key, query);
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
    const at = html.headCloseOffset_() ?? html.firstSafeOffset_();

    if (at === undefined) {
      controller.enqueue(bytes);
    } else {
      enqueueAround(controller, bytes, at, takeScript());
    }
  }

  // TypeScript's Transformer lacks `cancel`.
  const transformer: Transformer<Uint8Array, Uint8Array> & { readonly cancel: () => void } = {
    transform(chunk, controller) {
      clearTimeout(timer);

      if (applicationPhase?.kind_ === PHASE_SHELL) {
        const { chunks_ } = applicationPhase;
        chunks_.push(chunk);
        html.read_(chunk, 0);

        timer = setTimeout(() => {
          try {
            emitShell(controller, chunks_);
          } catch (error) {
            controller.error(error);
          }

          applicationPhase = undefined;
        }, 0);

        return;
      }

      if (applicationPhase?.kind_ === PHASE_IN_FLUSH) {
        html.read_(chunk, 0);
        controller.enqueue(chunk);
      } else {
        const at = html.toSafePoint_(chunk, 0);

        if (at === undefined) {
          controller.enqueue(chunk);
        } else {
          html.read_(chunk, at);
          enqueueAround(controller, chunk, at, takeScript());
          applicationPhase = { kind_: PHASE_IN_FLUSH };
        }
      }

      timer = setTimeout(() => {
        applicationPhase = undefined;
      }, 0);
    },
    flush(controller) {
      clearTimeout(timer);

      if (applicationPhase?.kind_ === PHASE_SHELL) {
        emitShell(controller, applicationPhase.chunks_);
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
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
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
