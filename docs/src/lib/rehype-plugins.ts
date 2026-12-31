import type { rehypeToc } from "fumadocs-core/mdx-plugins/rehype-toc";

type Root = Parameters<ReturnType<typeof rehypeToc>>[0];

type Element = Extract<Root["children"][number], { type: "element" }>;

type Node = Element["children"][number];

const INLINE_TAGS = new Set(["a", "em", "strong"]);

const OPENING_MARKS = /[\p{Ps}\p{Pi}]+$/u;

const NEXT_WORD_AND_MARKS =
  /^(?:\u{A0}\p{Script=Hiragana}+(?:\p{Script=Han}+\p{Script=Hiragana}*)?)?[\p{Pe}\p{Pf}\p{Po}\p{Script=Latin}]*/u;

function isCode(node: Node | undefined): boolean {
  return (
    node?.type === "element" &&
    (node.tagName === "code" ||
      (INLINE_TAGS.has(node.tagName) && node.children.length === 1 && isCode(node.children[0])))
  );
}

function match(node: Node | undefined, pattern: RegExp) {
  return node?.type === "text" ? (pattern.exec(node.value)?.[0] ?? "") : "";
}

function toCodeBox(code: Node, before: string, after: string): Element {
  return {
    type: "element",
    tagName: "span",
    properties: { className: ["inline-block", "max-w-full", "wrap-break-word"] },
    children: [
      { type: "text", value: before },
      code,
      { type: "text", value: after.replace("\u{A0}", " ") },
    ],
  };
}

function boxCodes(nodes: readonly Node[]): Node[] {
  return nodes.map((node, index) => {
    const previous = nodes[index - 1];
    const next = nodes[index + 1];

    if (isCode(node)) {
      return toCodeBox(node, match(previous, OPENING_MARKS), match(next, NEXT_WORD_AND_MARKS));
    }

    if (node.type !== "text") {
      return node;
    }

    const start = isCode(previous) ? match(node, NEXT_WORD_AND_MARKS).length : 0;
    const end = isCode(next) ? match(node, OPENING_MARKS).length : 0;

    return { ...node, value: node.value.slice(start, node.value.length - end) };
  });
}

function visit(element: Element, isInText: boolean) {
  if (element.tagName === "table" || element.tagName === "pre" || isCode(element)) {
    return;
  }

  const isText = isInText || element.tagName === "p" || element.tagName === "li";

  for (const child of element.children) {
    if (child.type === "element") {
      visit(child, isText);
    }
  }

  if (isText) {
    element.children = boxCodes(element.children);
  }
}

function rehypeCodeBoxes() {
  return (tree: Root) => {
    for (const child of tree.children) {
      if (child.type === "element") {
        visit(child, false);
      }
    }
  };
}

export const rehypePlugins = [rehypeCodeBoxes];
