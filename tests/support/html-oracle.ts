import { html as spec, parse } from "parse5";
import type { DefaultTreeAdapterMap } from "parse5";

import { INBOX } from "../../src/core/transfer.ts";

type ParentNode = DefaultTreeAdapterMap["parentNode"];

type ChildNode = DefaultTreeAdapterMap["childNode"];

type Verdict = "run" | "inert";

const MARKER = "/*injected*/";

export const INJECTED_SCRIPT = `<script>${MARKER}</script>`;

function isInjected(node: ChildNode): boolean {
  const [content] = "childNodes" in node ? node.childNodes : [];

  return (
    node.nodeName === "script" &&
    "childNodes" in node &&
    node.childNodes.length === 1 &&
    content !== undefined &&
    "value" in content &&
    (content.value === MARKER || content.value.startsWith(`(self.${INBOX}||=[]).push(`))
  );
}

// The children of a node as the browser leaves them once each injected script has run and
// removed itself: the parser then appends the text that follows to the text before the script.
function settledChildren(parent: ParentNode, found: Verdict[], inHtml: boolean): ChildNode[] {
  const children: ChildNode[] = [];

  for (const child of parent.childNodes) {
    if (isInjected(child) && "namespaceURI" in child) {
      found.push(inHtml && child.namespaceURI === spec.NS.HTML ? "run" : "inert");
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

function describeNode(node: ChildNode, depth: number, found: Verdict[], inHtml: boolean): string[] {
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

  for (const child of settledChildren(node, found, inHtml)) {
    lines.push(...describeNode(child, depth + 1, found, inHtml));
  }

  if ("content" in node) {
    lines.push(`${indent}  #content`);

    for (const child of settledChildren(node.content, found, false)) {
      lines.push(...describeNode(child, depth + 2, found, false));
    }
  }

  return lines;
}

export interface ParsedHtml {
  readonly mode: string;
  readonly tree: string;
  readonly injected: readonly Verdict[];
}

export function parseHtml(html: string): ParsedHtml {
  const document = parse(html, { scriptingEnabled: true });
  const found: Verdict[] = [];

  const tree = settledChildren(document, found, true)
    .flatMap((child) => {
      return describeNode(child, 0, found, true);
    })
    .join("\n");

  return { mode: document.mode, tree, injected: found };
}
