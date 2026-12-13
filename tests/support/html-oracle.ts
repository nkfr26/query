import { html as spec, parse } from "parse5";
import type { DefaultTreeAdapterMap } from "parse5";

import { INBOX } from "../../src/core/transfer.ts";

type ParentNode = DefaultTreeAdapterMap["parentNode"];

type ChildNode = DefaultTreeAdapterMap["childNode"];

type Verdict = "run" | "inert";

const MARKER = "/*injected*/";

export const INJECTED_SCRIPT = `<script>${MARKER}</script>`;

export interface InjectedScript {
  readonly verdict: Verdict;
  readonly text: string;
  readonly nonce: string | null;
}

function injectedScriptOf(node: ChildNode, inHtml: boolean): InjectedScript | undefined {
  const [content] = "childNodes" in node ? node.childNodes : [];

  if (
    node.nodeName !== "script" ||
    !("childNodes" in node) ||
    !("namespaceURI" in node) ||
    node.childNodes.length !== 1 ||
    content === undefined ||
    !("value" in content) ||
    (content.value !== MARKER && !content.value.startsWith(`(self.${INBOX}||=[]).push(`))
  ) {
    return undefined;
  }

  const nonce =
    node.attrs.find((attr) => {
      return attr.name === "nonce";
    })?.value ?? null;

  return {
    verdict: inHtml && node.namespaceURI === spec.NS.HTML ? "run" : "inert",
    text: content.value,
    nonce,
  };
}

function collectScripts(parent: ParentNode, found: InjectedScript[], inHtml: boolean): void {
  for (const child of parent.childNodes) {
    const script = injectedScriptOf(child, inHtml);

    if (script !== undefined) {
      found.push(script);
      continue;
    }

    if ("childNodes" in child) {
      collectScripts(child, found, inHtml);
    }

    if ("content" in child) {
      collectScripts(child.content, found, false);
    }
  }
}

// The children of a node as the browser leaves them once each injected script has run and
// removed itself: the parser then appends the text that follows to the text before the script.
function settledChildren(parent: ParentNode): ChildNode[] {
  const children: ChildNode[] = [];

  for (const child of parent.childNodes) {
    if (injectedScriptOf(child, true) !== undefined) {
      continue;
    }

    const previous = children.at(-1);

    if (
      child.nodeName === "#text" &&
      previous?.nodeName === "#text" &&
      "value" in child &&
      "value" in previous
    ) {
      children[children.length - 1] = { ...previous, value: previous.value + child.value };
    } else {
      children.push(child);
    }
  }

  return children;
}

function describeNode(node: ChildNode, depth: number): string[] {
  const indent = "  ".repeat(depth);

  if ("value" in node) {
    return [`${indent}#text ${JSON.stringify(node.value)}`];
  }

  if ("data" in node) {
    return [`${indent}#comment ${JSON.stringify(node.data)}`];
  }

  if (!("tagName" in node)) {
    return [`${indent}${node.nodeName}`];
  }

  const attributes = node.attrs
    .map(({ name, value }) => {
      return ` ${name}=${JSON.stringify(value)}`;
    })
    .join("");

  const lines = [`${indent}<${node.namespaceURI} ${node.tagName}${attributes}>`];

  for (const child of settledChildren(node)) {
    lines.push(...describeNode(child, depth + 1));
  }

  if ("content" in node) {
    lines.push(`${indent}  #content`);

    for (const child of settledChildren(node.content)) {
      lines.push(...describeNode(child, depth + 2));
    }
  }

  return lines;
}

export interface ParsedHtml {
  readonly mode: string;
  readonly tree: string;
  readonly injected: readonly Verdict[];
  readonly scripts: readonly InjectedScript[];
}

export function parseHtml(html: string): ParsedHtml {
  const document = parse(html, { scriptingEnabled: true });
  const scripts: InjectedScript[] = [];
  collectScripts(document, scripts, true);

  const tree = settledChildren(document)
    .flatMap((child) => {
      return describeNode(child, 0);
    })
    .join("\n");

  return {
    mode: document.mode,
    tree,
    injected: scripts.map((script) => {
      return script.verdict;
    }),
    scripts,
  };
}
