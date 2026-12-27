/*
This oracle owns where `injectQueryData` may place `<script>` tags in a streaming HTML response,
checked through `injectQueryData` against `parse5` (WHATWG's HTML parser). It owns
`src/core/html-position.ts#trackHtml`.

```ts
htmlStream.pipeThrough(injectQueryData(client));
// document shell     → script goes right before the first real </head> (outside comments, raw text, template, svg, math)
// non-document shell → script goes at byte 0 of the stream
// later flush        → script goes at the first safe point after tag/comment/raw-text/foreign/template boundaries
// unclosed unsafe    → no script is inserted inside raw text, plaintext, comments, template, svg, or math
```

Why is searching for `>` not enough? HTML changes parsing rules inside quoted attributes,
comments (`<!-->`, `<!--->`), bogus comments (`<?...>`, `<!...>`, `</1>`), raw-text elements
(`<script>`, `<style>`, `<title>`, `<textarea>`, `<noscript>`, `<iframe>`, `<xmp>`, `<noembed>`,
`<noframes>`), `<plaintext>`, `<template>`, and foreign `<svg>`/`<math>` subtrees (except their
HTML integration points), and a document's prologue (`<!DOCTYPE html><html>`) cannot take a script
before `<head>` or `<body>` opens.

Three parts decide each placement. The document prologue detector marks whether the first non-
whitespace token is `<html>` (a document) or anything else (a fragment safe at offset 0). The
HTML tokenizer tracks tags, attributes, comments, bogus comments, raw-text end-tag matching, and
`<plaintext>` across arbitrary UTF-8 byte chunk cuts, skipping runs of non-`<` bytes via
`Uint8Array#indexOf` once decided in `DATA` or unmatched in `RAWTEXT`. The container stack tracks
`<template>` depth and `<svg>`/`<math>` foreign namespaces together with their HTML integration
points (`svg`: `title`, `desc`, `foreignObject`; `math`: `mi`, `mo`, `mn`, `ms`, `mtext`).

The laws:

- Shell placement. For every HTML document or fragment, when cached data is ready during the shell,
  `injectQueryData` inserts the script before the first real `</head>` in a document, at byte 0 in a
  non-document fragment, or at the first safe point after the document prologue when no real
  `</head>` appears; removing the script yields the input byte for byte, `parse5` builds the
  identical DOM tree and parser mode, and the script runs.
- Streaming safe points. For every HTML stream cut at arbitrary byte offsets (including 1-byte
  chunks) across all HTML tokenizer states, raw-text elements, `<plaintext>`, `<template>`, `<svg>`,
  and `<math>`, every injected script runs without altering the `parse5` DOM tree, parser mode, or
  underlying HTML bytes; a script is inserted once the stream reaches a safe point after data
  arrives, never while the stream stays inside an unsafe context, and `DATA`/`RAWTEXT` runs skip
  straight to `<` via `indexOf`.

How the oracle knows: each history builds an HTML string from an edge-case catalog plus byte cut
points, runs it through `injectQueryData` on a fake clock, strips injected scripts to verify
byte-for-byte preservation, parses both original and injected HTML with `parse5`, and verifies
script executability, DOM/mode equality, safe-point injection presence, and `indexOf` fast-skip
usage.

Limits: HTML uses UTF-8 text without scripts that open `<!--` followed by `<script>` inside
script text (which breaks browser HTML parsing even without injection).
*/

import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type { Observation, Verdict } from "@tanstack/oracles";
import * as fc from "fast-check";
import { vi } from "vite-plus/test";

import { INBOX } from "../../src/core/transfer.ts";
import { defineQueries, injectQueryData } from "../../src/index.ts";
import { createTestClient } from "../support/client.ts";
import { parseHtml } from "../support/html-oracle.ts";
import { inOrder } from "../support/in-order.ts";

const encoder = new TextEncoder();

const INJECTED = new RegExp(
  String.raw`<script>\(self\.${INBOX}\|\|=\[\]\)\.push\(.*?\);document\.currentScript\.remove\(\)<\/script>`,
  "gsu"
);

const ROOT_PREFIX = '<!DOCTYPE html><html><head></head><body><div id="root">';
const ROOT_SUFFIX = "</div></body></html>";

const queries = defineQueries("html-position-oracle", {
  item: (id: number) => {
    return `v${id}`;
  },
});

function observed(trace: readonly Observation[], checkpoint: string) {
  return trace.find((entry) => {
    return entry.checkpoint === checkpoint;
  })?.value;
}

async function flushMicrotasks(times = 10): Promise<void> {
  if (times > 0) {
    await Promise.resolve();
    await flushMicrotasks(times - 1);
  }
}

type ShellSplit = "whole" | "text-cut" | "single-byte";

interface HtmlSpec {
  readonly kind:
    | "doc-head"
    | "doc-no-head"
    | "doc-head-in-comment"
    | "doc-head-in-script"
    | "doc-head-in-template"
    | "doc-head-in-svg"
    | "doc-prologue-only"
    | "fragment-text"
    | "fragment-tag"
    | "fragment-end-tag-before-html"
    | "fragment-comment-then-tag"
    | "fragment-whitespace-then-text";
  readonly leadingSpace: "" | " " | "\t\n\r\f";
  readonly split: ShellSplit;
}

const SHELL_STATES = [
  "before real </head>",
  "skip fake </head> in comment",
  "skip fake </head> in script",
  "skip fake </head> in template",
  "skip fake </head> in svg",
  "document without </head>",
  "document prologue stays unsafe",
  "fragment starts at byte 0",
  "end tag before html decides fragment",
  "text-boundary chunk split",
  "single-byte chunk split",
] as const;

type ShellState = (typeof SHELL_STATES)[number];

interface ShellTemplate {
  readonly html: string;
  readonly isDocument: boolean;
  readonly expectBeforeHeadClose: boolean;
  readonly expectInjected: boolean;
}

const SHELL_TEMPLATES: Record<
  HtmlSpec["kind"],
  {
    readonly body: string;
    readonly isDocument: boolean;
    readonly expectBeforeHeadClose: boolean;
    readonly expectInjected: boolean;
    readonly state: ShellState;
  }
> = {
  "doc-head": {
    body: "<!DOCTYPE html><!--pre--><html><head><title>hello world</title></head><body><p>hi</p></body></html>",
    isDocument: true,
    expectBeforeHeadClose: true,
    expectInjected: true,
    state: "before real </head>",
  },
  "doc-no-head": {
    body: "<!DOCTYPE html><html><body><p>hi</p></body></html>",
    isDocument: true,
    expectBeforeHeadClose: false,
    expectInjected: true,
    state: "document without </head>",
  },
  "doc-head-in-comment": {
    body: '<!DOCTYPE html><html><head><!--</head>--><meta charset="utf-8"></head><body><p>hi</p></body></html>',
    isDocument: true,
    expectBeforeHeadClose: true,
    expectInjected: true,
    state: "skip fake </head> in comment",
  },
  "doc-head-in-script": {
    body: '<!DOCTYPE html><html><head><script>var s="</head>"</script></head><body><p>hi</p></body></html>',
    isDocument: true,
    expectBeforeHeadClose: true,
    expectInjected: true,
    state: "skip fake </head> in script",
  },
  "doc-head-in-template": {
    body: "<!DOCTYPE html><html><head><template></head></template></head><body><p>hi</p></body></html>",
    isDocument: true,
    expectBeforeHeadClose: true,
    expectInjected: true,
    state: "skip fake </head> in template",
  },
  "doc-head-in-svg": {
    body: "<!DOCTYPE html><html><body><svg></head></svg><p>hi</p></body></html>",
    isDocument: true,
    expectBeforeHeadClose: false,
    expectInjected: true,
    state: "skip fake </head> in svg",
  },
  "doc-prologue-only": {
    body: "<!DOCTYPE html><html>",
    isDocument: true,
    expectBeforeHeadClose: false,
    expectInjected: false,
    state: "document prologue stays unsafe",
  },
  "fragment-text": {
    body: "hello<p>world</p>",
    isDocument: false,
    expectBeforeHeadClose: false,
    expectInjected: true,
    state: "fragment starts at byte 0",
  },
  "fragment-tag": {
    body: '<div class="a">hi</div>',
    isDocument: false,
    expectBeforeHeadClose: false,
    expectInjected: true,
    state: "fragment starts at byte 0",
  },
  "fragment-end-tag-before-html": {
    body: "</p><html>",
    isDocument: false,
    expectBeforeHeadClose: false,
    expectInjected: true,
    state: "end tag before html decides fragment",
  },
  "fragment-comment-then-tag": {
    body: "<!--c--><div>ok</div>",
    isDocument: false,
    expectBeforeHeadClose: false,
    expectInjected: true,
    state: "fragment starts at byte 0",
  },
  "fragment-whitespace-then-text": {
    body: "   plain text",
    isDocument: false,
    expectBeforeHeadClose: false,
    expectInjected: true,
    state: "fragment starts at byte 0",
  },
};

function renderShellTemplate(spec: HtmlSpec): ShellTemplate {
  const entry = SHELL_TEMPLATES[spec.kind];

  return {
    html: `${spec.leadingSpace}${entry.body}`,
    isDocument: entry.isDocument,
    expectBeforeHeadClose: entry.expectBeforeHeadClose,
    expectInjected: entry.expectInjected,
  };
}

function shellReach(spec: HtmlSpec): ShellState[] {
  const states: ShellState[] = [SHELL_TEMPLATES[spec.kind].state];

  if (spec.split === "text-cut") {
    states.push("text-boundary chunk split");
  } else if (spec.split === "single-byte") {
    states.push("single-byte chunk split");
  }

  return states;
}

const shellSpecArb: fc.Arbitrary<HtmlSpec> = fc.record({
  kind: fc.constantFrom(
    "doc-head" as const,
    "doc-no-head" as const,
    "doc-head-in-comment" as const,
    "doc-head-in-script" as const,
    "doc-head-in-template" as const,
    "doc-head-in-svg" as const,
    "doc-prologue-only" as const,
    "fragment-text" as const,
    "fragment-tag" as const,
    "fragment-end-tag-before-html" as const,
    "fragment-comment-then-tag" as const,
    "fragment-whitespace-then-text" as const
  ),
  leadingSpace: fc.constantFrom("" as const, " " as const, "\t\n\r\f" as const),
  split: fc.constantFrom("whole" as const, "text-cut" as const, "single-byte" as const),
});

interface ShellObservation {
  readonly threw: boolean;
  readonly bytesPreserved: boolean;
  readonly domPreserved: boolean;
  readonly allScriptsRun: boolean;
  readonly injectedCount: number;
  readonly placementValid: boolean;
}

function splitShellBytes(bytes: Uint8Array, html: string, split: ShellSplit): Uint8Array[] {
  if (split === "single-byte") {
    return Array.from({ length: bytes.length }, (_, index) => {
      return bytes.subarray(index, index + 1);
    });
  }

  if (split === "text-cut") {
    const titleClose = html.indexOf("</title>");
    const cut = titleClose > 2 ? titleClose - 2 : Math.max(1, Math.floor(bytes.length / 2));

    return [bytes.subarray(0, cut), bytes.subarray(cut)];
  }

  return [bytes];
}

async function runShell(spec: HtmlSpec): Promise<ShellObservation> {
  vi.useFakeTimers();

  try {
    const template = renderShellTemplate(spec);
    const client = createTestClient();
    client.set(queries.item(1), "v1");

    const { readable, writable } = injectQueryData(client);
    const output = new Response(readable).text();
    const writer = writable.getWriter();
    const bytes = encoder.encode(template.html);
    const chunks = splitShellBytes(bytes, template.html, spec.split);

    await inOrder(chunks.values(), async (chunk) => {
      void writer.write(chunk);
      await flushMicrotasks(2);
    });

    await writer.close();
    const html = await output;
    const prefix = template.isDocument ? "" : ROOT_PREFIX;
    const suffix = template.isDocument ? "" : ROOT_SUFFIX;
    const before = parseHtml(`${prefix}${template.html}${suffix}`);
    const after = parseHtml(`${prefix}${html}${suffix}`);
    const stripped = html.replaceAll(INJECTED, "");
    const match = INJECTED.exec(html);
    INJECTED.lastIndex = 0;

    let placementValid = true;

    if (template.expectInjected) {
      if (match === null) {
        placementValid = false;
      } else if (template.expectBeforeHeadClose) {
        placementValid = html.slice(match.index + match[0].length).startsWith("</head>");
      } else if (!template.isDocument) {
        placementValid = match.index === 0;
      }
    } else {
      placementValid = match === null;
    }

    return {
      threw: false,
      bytesPreserved: stripped === template.html,
      domPreserved: after.mode === before.mode && after.tree === before.tree,
      allScriptsRun: after.injected.every((verdict) => {
        return verdict === "run";
      }),
      injectedCount: after.injected.length,
      placementValid,
    };
  } catch {
    return {
      threw: true,
      bytesPreserved: false,
      domPreserved: false,
      allScriptsRun: false,
      injectedCount: 0,
      placementValid: false,
    };
  } finally {
    vi.useRealTimers();
  }
}

const SHELL_LAW = "html-position/shell-placement";

oracleProperty({
  id: SHELL_LAW,
  law: {
    statement:
      "For every HTML document or fragment, shell data is placed right before the first real </head> in a document, at byte 0 in a fragment, or at the first safe point after the document prologue when no real </head> exists (and omitted if only the document prologue is written), preserving bytes, DOM tree, parser mode, and runnable script status.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-05: data fetched while the shell renders goes before </head>. In a stream that is not a document, it goes at the start. React hydrates each part as it arrives, and a component whose data is missing fetches it again. A script goes only right after the > of a tag, outside the contents of script and style elements, template, svg, and math.",
    limits:
      "Shell HTML covers documents with and without </head>, fake </head> inside comments/script/template/svg, prologue-only documents, and non-document fragments.",
  },
  histories: {
    arbitrary: shellSpecArb,
    runs: 50,
    fixedSeeds: [20_261_221],
    states: SHELL_STATES,
    constructed: [
      {
        name: "document with real </head>",
        enters: ["before real </head>"],
        build: (): HtmlSpec => {
          return { kind: "doc-head", leadingSpace: "", split: "whole" };
        },
      },
      {
        name: "document split inside text before </head>",
        enters: ["before real </head>", "text-boundary chunk split"],
        build: (): HtmlSpec => {
          return { kind: "doc-head", leadingSpace: "", split: "text-cut" };
        },
      },
      {
        name: "document with </head> inside comment split byte by byte",
        enters: ["skip fake </head> in comment", "single-byte chunk split"],
        build: (): HtmlSpec => {
          return { kind: "doc-head-in-comment", leadingSpace: "\t\n\r\f", split: "single-byte" };
        },
      },
      {
        name: "document with </head> inside script",
        enters: ["skip fake </head> in script"],
        build: (): HtmlSpec => {
          return { kind: "doc-head-in-script", leadingSpace: "", split: "whole" };
        },
      },
      {
        name: "document with </head> inside template",
        enters: ["skip fake </head> in template"],
        build: (): HtmlSpec => {
          return { kind: "doc-head-in-template", leadingSpace: "", split: "whole" };
        },
      },
      {
        name: "document with </head> inside svg",
        enters: ["skip fake </head> in svg"],
        build: (): HtmlSpec => {
          return { kind: "doc-head-in-svg", leadingSpace: "", split: "whole" };
        },
      },
      {
        name: "document without </head>",
        enters: ["document without </head>"],
        build: (): HtmlSpec => {
          return { kind: "doc-no-head", leadingSpace: "", split: "whole" };
        },
      },
      {
        name: "document prologue only has no safe point",
        enters: ["document prologue stays unsafe"],
        build: (): HtmlSpec => {
          return { kind: "doc-prologue-only", leadingSpace: " ", split: "whole" };
        },
      },
      {
        name: "fragment injects at byte 0",
        enters: ["fragment starts at byte 0"],
        build: (): HtmlSpec => {
          return { kind: "fragment-tag", leadingSpace: "", split: "whole" };
        },
      },
      {
        name: "end tag before html decides fragment at byte 0",
        enters: ["end tag before html decides fragment"],
        build: (): HtmlSpec => {
          return { kind: "fragment-end-tag-before-html", leadingSpace: "", split: "whole" };
        },
      },
    ],
  },
  model: (spec) => {
    const template = renderShellTemplate(spec);

    return {
      threw: false,
      bytesPreserved: true,
      domPreserved: true,
      allScriptsRun: true,
      injectedCount: template.expectInjected ? 1 : 0,
      placementValid: true,
      reach: shellReach(spec),
    };
  },
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: async (spec, observe) => {
    observe("shell", await runShell(spec));
  },
  check: (_spec, trace, expected): Verdict => {
    return (
      differs("shell", SHELL_LAW, observed(trace, "shell"), {
        threw: expected.threw,
        bytesPreserved: expected.bytesPreserved,
        domPreserved: expected.domPreserved,
        allScriptsRun: expected.allScriptsRun,
        injectedCount: expected.injectedCount,
        placementValid: expected.placementValid,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "script placed inside fake </head> in template",
      law: SHELL_LAW,
      history: { constructed: "document with </head> inside template" },
      corrupt: (trace) => {
        return trace.map((entry) => {
          return entry.checkpoint === "shell"
            ? {
                ...entry,
                value: {
                  threw: false,
                  bytesPreserved: true,
                  domPreserved: true,
                  allScriptsRun: false,
                  injectedCount: 1,
                  placementValid: false,
                },
              }
            : entry;
        });
      },
    },
  ],
  owns: ["src/core/html-position.ts#trackHtml"],
});

type SafeCaseKind =
  | "ascii-upper-a"
  | "ascii-upper-z"
  | "ascii-lower-az"
  | "attrs-quoted"
  | "attr-empty-value"
  | "attr-unquoted-simple"
  | "attr-space-before-quoted"
  | "attr-unquoted-with-quote"
  | "attr-unquoted-then-quoted-gt"
  | "attr-unquoted-equals-quote-gt"
  | "tag-open-non-letter-unsafe"
  | "tag-open-double-lt"
  | "processing-instruction"
  | "end-tag-bogus"
  | "end-tag-empty-unsafe"
  | "comment-safe-point"
  | "comment-abrupt"
  | "markup-decl-abrupt"
  | "markup-decl-non-dash"
  | "markup-dash-abrupt"
  | "markup-dash-bogus"
  | "rawtext-end-tag-space"
  | "rawtext-script-near-miss"
  | "rawtext-all-elements"
  | "plaintext-blocks-rest"
  | "template-nested"
  | "template-with-svg-template"
  | "template-with-nested-svg-template"
  | "svg-attr-not-self-closing"
  | "svg-space-before-gt"
  | "svg-self-closing"
  | "svg-attr-self-closing"
  | "svg-attr-slash-not-self-closing"
  | "svg-integration-html-style"
  | "svg-integration-pop"
  | "svg-self-closing-integration"
  | "svg-non-integration-style"
  | "svg-nested-title-rawtext"
  | "svg-nested-svg"
  | "svg-nested-svg-style"
  | "math-integration-html-style"
  | "unmatched-end-tags"
  | "unclosed-comment"
  | "unclosed-svg"
  | "unclosed-template"
  | "fast-skip-data"
  | "fast-skip-rawtext";

interface SafePointHistory {
  readonly kind: SafeCaseKind;
  readonly cutMode: "whole" | "mid" | "single-byte";
}

const SAFE_STATES = [
  "ascii letter boundaries",
  "quoted and unquoted attributes",
  "tag-open non-letter and processing instruction",
  "bogus and empty end tags",
  "comments and markup declarations",
  "rawtext near-miss and all elements",
  "plaintext blocks remaining bytes",
  "nested and foreign template",
  "svg integration points and rawtext",
  "svg self-closing vs slash in attr",
  "math integration points",
  "unmatched end tags",
  "unclosed unsafe context blocks injection",
  "fast skip uses indexOf in DATA and RAWTEXT",
] as const;

type SafeState = (typeof SAFE_STATES)[number];

interface SafeCase {
  readonly body: string;
  readonly expectLaterInjection: boolean;
  readonly expectFastSkip?: boolean;
  readonly state: SafeState;
}

const SAFE_PREFIX = "<p>s</p>x";

const SAFE_CASES: Record<SafeCaseKind, SafeCase> = {
  "ascii-upper-a": {
    body: "<A>tail",
    expectLaterInjection: true,
    state: "ascii letter boundaries",
  },
  "ascii-upper-z": {
    body: "<Z>tail",
    expectLaterInjection: true,
    state: "ascii letter boundaries",
  },
  "ascii-lower-az": {
    body: "<a>mid<z>tail",
    expectLaterInjection: true,
    state: "ascii letter boundaries",
  },
  "attrs-quoted": {
    body: `<div a="x>y" b='p>q'>tail`,
    expectLaterInjection: true,
    state: "quoted and unquoted attributes",
  },
  "attr-empty-value": {
    body: "<p a=>tail",
    expectLaterInjection: true,
    state: "quoted and unquoted attributes",
  },
  "attr-unquoted-simple": {
    body: "<p a=x>tail",
    expectLaterInjection: true,
    state: "quoted and unquoted attributes",
  },
  "attr-space-before-quoted": {
    body: '<p a= "b>c">tail',
    expectLaterInjection: true,
    state: "quoted and unquoted attributes",
  },
  "attr-unquoted-with-quote": {
    body: '<p a=b"c>d"',
    expectLaterInjection: true,
    state: "quoted and unquoted attributes",
  },
  "attr-unquoted-then-quoted-gt": {
    body: '<p a=x title="b>c">tail',
    expectLaterInjection: true,
    state: "quoted and unquoted attributes",
  },
  "attr-unquoted-equals-quote-gt": {
    body: '<p a=bc="d>e"',
    expectLaterInjection: true,
    state: "quoted and unquoted attributes",
  },
  "tag-open-non-letter-unsafe": {
    body: "<1>tail",
    expectLaterInjection: false,
    state: "tag-open non-letter and processing instruction",
  },
  "tag-open-double-lt": {
    body: "<<p>tail",
    expectLaterInjection: true,
    state: "tag-open non-letter and processing instruction",
  },
  "processing-instruction": {
    body: '<?xml version="1"?>tail',
    expectLaterInjection: true,
    state: "tag-open non-letter and processing instruction",
  },
  "end-tag-bogus": {
    body: "</1>tail",
    expectLaterInjection: true,
    state: "bogus and empty end tags",
  },
  "end-tag-empty-unsafe": {
    body: "</>a>",
    expectLaterInjection: false,
    state: "bogus and empty end tags",
  },
  "comment-safe-point": {
    body: "<!--c-->tail",
    expectLaterInjection: true,
    state: "comments and markup declarations",
  },
  "comment-abrupt": {
    body: "<!--><!---><!-- a -- b --! -->tail",
    expectLaterInjection: true,
    state: "comments and markup declarations",
  },
  "markup-decl-abrupt": {
    body: "<!>tail",
    expectLaterInjection: true,
    state: "comments and markup declarations",
  },
  "markup-decl-non-dash": {
    body: "<!x-a>tail",
    expectLaterInjection: true,
    state: "comments and markup declarations",
  },
  "markup-dash-abrupt": {
    body: "<!->tail",
    expectLaterInjection: true,
    state: "comments and markup declarations",
  },
  "markup-dash-bogus": {
    body: "<!-a>tail",
    expectLaterInjection: true,
    state: "comments and markup declarations",
  },
  "rawtext-end-tag-space": {
    body: "<script>a</script >tail",
    expectLaterInjection: true,
    state: "rawtext near-miss and all elements",
  },
  "rawtext-script-near-miss": {
    body: "<SCRIPT>a</scrip>b</scriptx>c<</script/>tail",
    expectLaterInjection: true,
    state: "rawtext near-miss and all elements",
  },
  "rawtext-all-elements": {
    body:
      "<style>a>b</style><title>t</title><textarea>x</textarea>" +
      "<noscript><p>n</p></noscript><iframe>f</iframe><xmp>x</xmp>" +
      "<noembed>e</noembed><noframes>nf</noframes>tail",
    expectLaterInjection: true,
    state: "rawtext near-miss and all elements",
  },
  "plaintext-blocks-rest": {
    body: "<plaintext><div>never safe</div>",
    expectLaterInjection: false,
    state: "plaintext blocks remaining bytes",
  },
  "template-nested": {
    body: "<template><template><p>in</p></template><div>still in</div></template>tail",
    expectLaterInjection: true,
    state: "nested and foreign template",
  },
  "template-with-svg-template": {
    body: "<template><svg><template></template></svg></template>tail",
    expectLaterInjection: true,
    state: "nested and foreign template",
  },
  "template-with-nested-svg-template": {
    body: "<template><svg><svg><template></template></svg></svg></template>tail",
    expectLaterInjection: true,
    state: "nested and foreign template",
  },
  "svg-attr-not-self-closing": {
    body: '<svg id="x" ><g>',
    expectLaterInjection: false,
    state: "svg self-closing vs slash in attr",
  },
  "svg-space-before-gt": {
    body: "<svg ><g>",
    expectLaterInjection: false,
    state: "svg self-closing vs slash in attr",
  },
  "svg-self-closing": {
    body: "<svg/>tail",
    expectLaterInjection: true,
    state: "svg self-closing vs slash in attr",
  },
  "svg-attr-self-closing": {
    body: "<svg a/>tail",
    expectLaterInjection: true,
    state: "svg self-closing vs slash in attr",
  },
  "svg-attr-slash-not-self-closing": {
    body: '<svg data="/"><g>',
    expectLaterInjection: false,
    state: "svg self-closing vs slash in attr",
  },
  "svg-integration-html-style": {
    body: "<svg><g><title><style><!--</style></title></g></svg>tail",
    expectLaterInjection: true,
    state: "svg integration points and rawtext",
  },
  "svg-integration-pop": {
    body: "<svg><title>t</title><style><!--</style></svg>tail",
    expectLaterInjection: false,
    state: "svg integration points and rawtext",
  },
  "svg-self-closing-integration": {
    body: "<svg><title/><style><!--</style></svg>tail",
    expectLaterInjection: false,
    state: "svg integration points and rawtext",
  },
  "svg-non-integration-style": {
    body: "<svg><g><style><!--</style></g></svg>tail",
    expectLaterInjection: false,
    state: "svg integration points and rawtext",
  },
  "svg-nested-title-rawtext": {
    body: "<svg><title><title>t</title><style><!--</style></title></svg>tail",
    expectLaterInjection: true,
    state: "svg integration points and rawtext",
  },
  "svg-nested-svg": {
    body: "<svg><svg></svg><g>",
    expectLaterInjection: false,
    state: "svg integration points and rawtext",
  },
  "svg-nested-svg-style": {
    body: "<svg><svg><g><style><!--</style></g></svg></svg>tail",
    expectLaterInjection: false,
    state: "svg integration points and rawtext",
  },
  "math-integration-html-style": {
    body: "<math><mrow><mi><style><!--</style></mi></mrow></math>tail",
    expectLaterInjection: true,
    state: "math integration points",
  },
  "unmatched-end-tags": {
    body: "</template></svg></math>tail",
    expectLaterInjection: true,
    state: "unmatched end tags",
  },
  "unclosed-comment": {
    body: "<!-- unclosed <div>x</div>",
    expectLaterInjection: false,
    state: "unclosed unsafe context blocks injection",
  },
  "unclosed-svg": {
    body: "<svg><g><p>inside svg</p>",
    expectLaterInjection: false,
    state: "unclosed unsafe context blocks injection",
  },
  "unclosed-template": {
    body: "<template><div>inside template</div>",
    expectLaterInjection: false,
    state: "unclosed unsafe context blocks injection",
  },
  "fast-skip-data": {
    body: "日本語😀 plain text without lt<p>tail",
    expectLaterInjection: true,
    expectFastSkip: true,
    state: "fast skip uses indexOf in DATA and RAWTEXT",
  },
  "fast-skip-rawtext": {
    body: '<script>const s = "no lt here";</script>tail',
    expectLaterInjection: true,
    expectFastSkip: true,
    state: "fast skip uses indexOf in DATA and RAWTEXT",
  },
};

const safePointArb: fc.Arbitrary<SafePointHistory> = fc.record({
  kind: fc.constantFrom(
    "ascii-upper-a" as const,
    "ascii-upper-z" as const,
    "ascii-lower-az" as const,
    "attrs-quoted" as const,
    "attr-empty-value" as const,
    "attr-unquoted-simple" as const,
    "attr-space-before-quoted" as const,
    "attr-unquoted-with-quote" as const,
    "attr-unquoted-then-quoted-gt" as const,
    "attr-unquoted-equals-quote-gt" as const,
    "tag-open-non-letter-unsafe" as const,
    "tag-open-double-lt" as const,
    "processing-instruction" as const,
    "end-tag-bogus" as const,
    "end-tag-empty-unsafe" as const,
    "comment-safe-point" as const,
    "comment-abrupt" as const,
    "markup-decl-abrupt" as const,
    "markup-decl-non-dash" as const,
    "markup-dash-abrupt" as const,
    "markup-dash-bogus" as const,
    "rawtext-end-tag-space" as const,
    "rawtext-script-near-miss" as const,
    "rawtext-all-elements" as const,
    "plaintext-blocks-rest" as const,
    "template-nested" as const,
    "template-with-svg-template" as const,
    "template-with-nested-svg-template" as const,
    "svg-attr-not-self-closing" as const,
    "svg-space-before-gt" as const,
    "svg-self-closing" as const,
    "svg-attr-self-closing" as const,
    "svg-attr-slash-not-self-closing" as const,
    "svg-integration-html-style" as const,
    "svg-integration-pop" as const,
    "svg-self-closing-integration" as const,
    "svg-non-integration-style" as const,
    "svg-nested-title-rawtext" as const,
    "svg-nested-svg" as const,
    "svg-nested-svg-style" as const,
    "math-integration-html-style" as const,
    "unmatched-end-tags" as const,
    "unclosed-comment" as const,
    "unclosed-svg" as const,
    "unclosed-template" as const,
    "fast-skip-data" as const,
    "fast-skip-rawtext" as const
  ),
  cutMode: fc.constantFrom("whole" as const, "mid" as const, "single-byte" as const),
});

function splitBodyChunks(
  bodyBytes: Uint8Array,
  cutMode: SafePointHistory["cutMode"]
): Uint8Array[] {
  if (cutMode === "single-byte") {
    return Array.from({ length: bodyBytes.length }, (_, index) => {
      return bodyBytes.subarray(index, index + 1);
    });
  }

  if (cutMode === "mid" && bodyBytes.length > 1) {
    const cut = Math.floor(bodyBytes.length / 2);

    return [bodyBytes.subarray(0, cut), bodyBytes.subarray(cut)];
  }

  return [bodyBytes];
}

function trackIndexOf(chunk: Uint8Array, onCall: () => void): Uint8Array {
  chunk.indexOf = (searchElement: number, fromIndex?: number): number => {
    onCall();

    return Uint8Array.prototype.indexOf.call(chunk, searchElement, fromIndex);
  };

  return chunk;
}

interface SafeObservation {
  readonly threw: boolean;
  readonly bytesPreserved: boolean;
  readonly domPreserved: boolean;
  readonly allScriptsRun: boolean;
  readonly laterInjected: boolean;
  readonly usedFastSkip: boolean;
}

async function runSafePoints(history: SafePointHistory): Promise<SafeObservation> {
  vi.useFakeTimers();

  try {
    const testCase = SAFE_CASES[history.kind];
    const client = createTestClient();
    const { readable, writable } = injectQueryData(client);
    const output = new Response(readable).text();
    const writer = writable.getWriter();

    void writer.write(encoder.encode(SAFE_PREFIX));
    await flushMicrotasks(4);
    vi.advanceTimersByTime(0);
    await flushMicrotasks(4);

    client.set(queries.item(2), "v2");

    let indexOfCalls = 0;
    const rawChunks = splitBodyChunks(encoder.encode(testCase.body), history.cutMode);

    const chunks =
      testCase.expectFastSkip === true && history.cutMode === "whole"
        ? rawChunks.map((chunk) => {
            return trackIndexOf(chunk, () => {
              indexOfCalls += 1;
            });
          })
        : rawChunks;

    await inOrder(chunks.values(), async (chunk) => {
      void writer.write(chunk);
      await flushMicrotasks(2);
    });

    await writer.close();
    const html = await output;
    const original = `${SAFE_PREFIX}${testCase.body}`;
    const before = parseHtml(`${ROOT_PREFIX}${original}${ROOT_SUFFIX}`);
    const after = parseHtml(`${ROOT_PREFIX}${html}${ROOT_SUFFIX}`);

    return {
      threw: false,
      bytesPreserved: html.replaceAll(INJECTED, "") === original,
      domPreserved: after.mode === before.mode && after.tree === before.tree,
      allScriptsRun: after.injected.every((verdict) => {
        return verdict === "run";
      }),
      laterInjected: after.injected.length > 0,
      usedFastSkip:
        testCase.expectFastSkip === true && history.cutMode === "whole" ? indexOfCalls > 0 : true,
    };
  } catch {
    return {
      threw: true,
      bytesPreserved: false,
      domPreserved: false,
      allScriptsRun: false,
      laterInjected: false,
      usedFastSkip: false,
    };
  } finally {
    vi.useRealTimers();
  }
}

const SAFE_LAW = "html-position/safe-points";

oracleProperty({
  id: SAFE_LAW,
  law: {
    statement:
      "For every post-shell HTML sequence cut at arbitrary byte boundaries across attributes, comments, raw-text elements, plaintext, template, svg, and math, injectQueryData never injects inside an unsafe context, injects once a safe point is reached when one exists, keeps bytes, DOM tree, and parser mode unchanged, produces only runnable scripts, and uses indexOf fast-skip for non-< runs in DATA and RAWTEXT.",
    authority:
      "Decision by nkfr26 (GitHub nkfr26), 2026-12-05: later data goes to the first safe place of the next flush. A safe place is right after the > of a tag and outside the contents of script and style elements, template, svg, and math.",
    limits:
      "Each history tests one post-shell flush over an HTML snippet representing a tokenizer/namespace case, written whole, split at midpoint, or 1 byte at a time.",
  },
  histories: {
    arbitrary: safePointArb,
    runs: 120,
    fixedSeeds: [20_261_221],
    states: SAFE_STATES,
    constructed: [
      {
        name: "ASCII uppercase A boundary tag",
        enters: ["ascii letter boundaries"],
        build: (): SafePointHistory => {
          return { kind: "ascii-upper-a", cutMode: "whole" };
        },
      },
      {
        name: "ASCII uppercase Z boundary tag",
        enters: ["ascii letter boundaries"],
        build: (): SafePointHistory => {
          return { kind: "ascii-upper-z", cutMode: "whole" };
        },
      },
      {
        name: "ASCII lowercase a and z boundary tags",
        enters: ["ascii letter boundaries"],
        build: (): SafePointHistory => {
          return { kind: "ascii-lower-az", cutMode: "whole" };
        },
      },
      {
        name: "quoted attributes with > split byte by byte",
        enters: ["quoted and unquoted attributes"],
        build: (): SafePointHistory => {
          return { kind: "attrs-quoted", cutMode: "single-byte" };
        },
      },
      {
        name: "attribute with empty value before >",
        enters: ["quoted and unquoted attributes"],
        build: (): SafePointHistory => {
          return { kind: "attr-empty-value", cutMode: "whole" };
        },
      },
      {
        name: "simple unquoted attribute",
        enters: ["quoted and unquoted attributes"],
        build: (): SafePointHistory => {
          return { kind: "attr-unquoted-simple", cutMode: "whole" };
        },
      },
      {
        name: "whitespace before quoted attribute containing >",
        enters: ["quoted and unquoted attributes"],
        build: (): SafePointHistory => {
          return { kind: "attr-space-before-quoted", cutMode: "whole" };
        },
      },
      {
        name: "unquoted attribute containing quote and >",
        enters: ["quoted and unquoted attributes"],
        build: (): SafePointHistory => {
          return { kind: "attr-unquoted-with-quote", cutMode: "whole" };
        },
      },
      {
        name: "unquoted attribute followed by space and quoted >",
        enters: ["quoted and unquoted attributes"],
        build: (): SafePointHistory => {
          return { kind: "attr-unquoted-then-quoted-gt", cutMode: "whole" };
        },
      },
      {
        name: "unquoted attribute containing = and quote before >",
        enters: ["quoted and unquoted attributes"],
        build: (): SafePointHistory => {
          return { kind: "attr-unquoted-equals-quote-gt", cutMode: "whole" };
        },
      },
      {
        name: "non-letter after < stays text",
        enters: ["tag-open non-letter and processing instruction"],
        build: (): SafePointHistory => {
          return { kind: "tag-open-non-letter-unsafe", cutMode: "whole" };
        },
      },
      {
        name: "double < re-enters tag open for second <",
        enters: ["tag-open non-letter and processing instruction"],
        build: (): SafePointHistory => {
          return { kind: "tag-open-double-lt", cutMode: "whole" };
        },
      },
      {
        name: "processing instruction closes as bogus comment",
        enters: ["tag-open non-letter and processing instruction"],
        build: (): SafePointHistory => {
          return { kind: "processing-instruction", cutMode: "whole" };
        },
      },
      {
        name: "bogus end tag closes at >",
        enters: ["bogus and empty end tags"],
        build: (): SafePointHistory => {
          return { kind: "end-tag-bogus", cutMode: "whole" };
        },
      },
      {
        name: "empty end tag </> returns to text",
        enters: ["bogus and empty end tags"],
        build: (): SafePointHistory => {
          return { kind: "end-tag-empty-unsafe", cutMode: "whole" };
        },
      },
      {
        name: "comment closing creates a safe point",
        enters: ["comments and markup declarations"],
        build: (): SafePointHistory => {
          return { kind: "comment-safe-point", cutMode: "whole" };
        },
      },
      {
        name: "abrupt comments close at >",
        enters: ["comments and markup declarations"],
        build: (): SafePointHistory => {
          return { kind: "comment-abrupt", cutMode: "single-byte" };
        },
      },
      {
        name: "abrupt <!> closes immediately",
        enters: ["comments and markup declarations"],
        build: (): SafePointHistory => {
          return { kind: "markup-decl-abrupt", cutMode: "whole" };
        },
      },
      {
        name: "non-dash markup declaration closes at >",
        enters: ["comments and markup declarations"],
        build: (): SafePointHistory => {
          return { kind: "markup-decl-non-dash", cutMode: "whole" };
        },
      },
      {
        name: "abrupt <!-> closes immediately",
        enters: ["comments and markup declarations"],
        build: (): SafePointHistory => {
          return { kind: "markup-dash-abrupt", cutMode: "whole" };
        },
      },
      {
        name: "<!-a> closes as bogus comment at >",
        enters: ["comments and markup declarations"],
        build: (): SafePointHistory => {
          return { kind: "markup-dash-bogus", cutMode: "whole" };
        },
      },
      {
        name: "rawtext end tag with trailing whitespace",
        enters: ["rawtext near-miss and all elements"],
        build: (): SafePointHistory => {
          return { kind: "rawtext-end-tag-space", cutMode: "whole" };
        },
      },
      {
        name: "rawtext script with near-miss end tags",
        enters: ["rawtext near-miss and all elements"],
        build: (): SafePointHistory => {
          return { kind: "rawtext-script-near-miss", cutMode: "single-byte" };
        },
      },
      {
        name: "all rawtext elements",
        enters: ["rawtext near-miss and all elements"],
        build: (): SafePointHistory => {
          return { kind: "rawtext-all-elements", cutMode: "whole" };
        },
      },
      {
        name: "plaintext blocks injection for the rest of the stream",
        enters: ["plaintext blocks remaining bytes"],
        build: (): SafePointHistory => {
          return { kind: "plaintext-blocks-rest", cutMode: "whole" };
        },
      },
      {
        name: "nested template closes both levels before safe point",
        enters: ["nested and foreign template"],
        build: (): SafePointHistory => {
          return { kind: "template-nested", cutMode: "single-byte" };
        },
      },
      {
        name: "template inside svg does not decrement outer template count",
        enters: ["nested and foreign template"],
        build: (): SafePointHistory => {
          return { kind: "template-with-svg-template", cutMode: "whole" };
        },
      },
      {
        name: "template inside nested svg does not decrement outer template count",
        enters: ["nested and foreign template"],
        build: (): SafePointHistory => {
          return { kind: "template-with-nested-svg-template", cutMode: "whole" };
        },
      },
      {
        name: "svg with attribute and trailing space is not self-closing",
        enters: ["svg self-closing vs slash in attr"],
        build: (): SafePointHistory => {
          return { kind: "svg-attr-not-self-closing", cutMode: "whole" };
        },
      },
      {
        name: "svg with space before > is not self-closing",
        enters: ["svg self-closing vs slash in attr"],
        build: (): SafePointHistory => {
          return { kind: "svg-space-before-gt", cutMode: "whole" };
        },
      },
      {
        name: "self-closing svg creates safe point",
        enters: ["svg self-closing vs slash in attr"],
        build: (): SafePointHistory => {
          return { kind: "svg-self-closing", cutMode: "whole" };
        },
      },
      {
        name: "self-closing svg with attribute creates safe point",
        enters: ["svg self-closing vs slash in attr"],
        build: (): SafePointHistory => {
          return { kind: "svg-attr-self-closing", cutMode: "whole" };
        },
      },
      {
        name: "slash inside svg attribute does not self-close svg",
        enters: ["svg self-closing vs slash in attr"],
        build: (): SafePointHistory => {
          return { kind: "svg-attr-slash-not-self-closing", cutMode: "whole" };
        },
      },
      {
        name: "svg integration point reads nested style as HTML rawtext",
        enters: ["svg integration points and rawtext"],
        build: (): SafePointHistory => {
          return { kind: "svg-integration-html-style", cutMode: "whole" };
        },
      },
      {
        name: "closing svg integration point returns to foreign mode",
        enters: ["svg integration points and rawtext"],
        build: (): SafePointHistory => {
          return { kind: "svg-integration-pop", cutMode: "whole" };
        },
      },
      {
        name: "self-closing svg title does not enter HTML integration point",
        enters: ["svg integration points and rawtext"],
        build: (): SafePointHistory => {
          return { kind: "svg-self-closing-integration", cutMode: "whole" };
        },
      },
      {
        name: "svg non-integration element does not parse style as rawtext",
        enters: ["svg integration points and rawtext"],
        build: (): SafePointHistory => {
          return { kind: "svg-non-integration-style", cutMode: "whole" };
        },
      },
      {
        name: "nested rawtext title inside svg title does not pop integration point",
        enters: ["svg integration points and rawtext"],
        build: (): SafePointHistory => {
          return { kind: "svg-nested-title-rawtext", cutMode: "whole" };
        },
      },
      {
        name: "nested svg keeps outer svg open after inner closes",
        enters: ["svg integration points and rawtext"],
        build: (): SafePointHistory => {
          return { kind: "svg-nested-svg", cutMode: "whole" };
        },
      },
      {
        name: "nested svg stays in foreign mode for style comment",
        enters: ["svg integration points and rawtext"],
        build: (): SafePointHistory => {
          return { kind: "svg-nested-svg-style", cutMode: "whole" };
        },
      },
      {
        name: "math integration point reads nested style as HTML rawtext",
        enters: ["math integration points"],
        build: (): SafePointHistory => {
          return { kind: "math-integration-html-style", cutMode: "whole" };
        },
      },
      {
        name: "unmatched end tags do not underflow stacks",
        enters: ["unmatched end tags"],
        build: (): SafePointHistory => {
          return { kind: "unmatched-end-tags", cutMode: "whole" };
        },
      },
      {
        name: "unclosed comment blocks injection",
        enters: ["unclosed unsafe context blocks injection"],
        build: (): SafePointHistory => {
          return { kind: "unclosed-comment", cutMode: "whole" };
        },
      },
      {
        name: "unclosed svg blocks injection",
        enters: ["unclosed unsafe context blocks injection"],
        build: (): SafePointHistory => {
          return { kind: "unclosed-svg", cutMode: "whole" };
        },
      },
      {
        name: "unclosed template blocks injection",
        enters: ["unclosed unsafe context blocks injection"],
        build: (): SafePointHistory => {
          return { kind: "unclosed-template", cutMode: "whole" };
        },
      },
      {
        name: "fast skip uses indexOf in DATA text",
        enters: ["fast skip uses indexOf in DATA and RAWTEXT"],
        build: (): SafePointHistory => {
          return { kind: "fast-skip-data", cutMode: "whole" };
        },
      },
      {
        name: "fast skip uses indexOf in RAWTEXT",
        enters: ["fast skip uses indexOf in DATA and RAWTEXT"],
        build: (): SafePointHistory => {
          return { kind: "fast-skip-rawtext", cutMode: "whole" };
        },
      },
    ],
  },
  model: (history) => {
    const testCase = SAFE_CASES[history.kind];

    return {
      threw: false,
      bytesPreserved: true,
      domPreserved: true,
      allScriptsRun: true,
      laterInjected: testCase.expectLaterInjection,
      usedFastSkip: true,
      reach: [testCase.state],
    };
  },
  reached: (_, __, expected) => {
    return expected.reach;
  },
  driver: async (history, observe) => {
    observe("safe", await runSafePoints(history));
  },
  check: (_history, trace, expected): Verdict => {
    return (
      differs("safe", SAFE_LAW, observed(trace, "safe"), {
        threw: expected.threw,
        bytesPreserved: expected.bytesPreserved,
        domPreserved: expected.domPreserved,
        allScriptsRun: expected.allScriptsRun,
        laterInjected: expected.laterInjected,
        usedFastSkip: expected.usedFastSkip,
      }) ?? pass
    );
  },
  calibrations: [
    {
      name: "script injected inside unclosed comment fails safe-points law",
      law: SAFE_LAW,
      history: { constructed: "unclosed comment blocks injection" },
      corrupt: (trace) => {
        return trace.map((entry) => {
          return entry.checkpoint === "safe"
            ? {
                ...entry,
                value: {
                  threw: false,
                  bytesPreserved: true,
                  domPreserved: true,
                  allScriptsRun: false,
                  laterInjected: true,
                  usedFastSkip: true,
                },
              }
            : entry;
        });
      },
    },
  ],
  owns: ["src/core/html-position.ts#trackHtml"],
});
