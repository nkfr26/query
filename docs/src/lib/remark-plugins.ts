import { embedSource, replaceSource } from "fumadocs-core/mdx-plugins/stringifier";
import { createGenerator } from "fumadocs-typescript";
import type { Nodes, Root, RootContent } from "mdast";
import oxfmt from "ultracite/oxfmt";
import { format } from "vite-plus/fmt";

import { calls, descriptions } from "../api/descriptions.ts";
import type { CallText, Text } from "../api/descriptions.ts";
import { codeComments } from "./code-comments.ts";
import { figures } from "./figures.ts";
import type { Locale } from "./i18n.ts";

const HEADERS = { en: ["Name", "Type", "Description"], ja: ["名前", "型", "説明"] };

type File = Parameters<typeof replaceSource>[0];

interface Parser {
  readonly parse: (markdown: string) => { readonly type: string };
}

const CALLS = new Map<string, CallText>(Object.entries(calls));
const TABLES = new Map<string, Readonly<Record<string, Text>>>(Object.entries(descriptions));
const COMMENTS = new Map(Object.entries(codeComments));
const NAMES = [...CALLS.keys(), ...TABLES.keys()];

const generator = createGenerator();

async function toReaderImports(source: string): Promise<string> {
  const code = source
    .replaceAll("../../src/index.ts", "@nkfr26/query")
    .replaceAll("../../examples/todos/", "./");

  if (code === source) {
    return source;
  }

  const result = await format("example.tsx", code, {
    ...oxfmt,
    printWidth: 100,
    objectWrap: "collapse",
  });

  if (result.errors.length > 0) {
    throw new Error(`cannot format the example: ${JSON.stringify(result.errors)}\n${code}`);
  }

  return result.code.trimEnd();
}

function remarkImportPaths() {
  return async (tree: Root) => {
    await Promise.all(
      tree.children.map(async (node) => {
        if (node.type === "code") {
          node.value = await toReaderImports(node.value);
        }
      })
    );
  };
}

function translateComment(comment: string): string {
  const text = comment.replace("// ", "").replaceAll(/\n\s*\/\/ /gu, " ");
  const translation = COMMENTS.get(text);

  if (translation === undefined) {
    throw new Error(`no Japanese for the code comment: ${text}`);
  }

  return `// ${translation}`;
}

function toLocale(file: File): Locale {
  return file.path.endsWith(".ja.mdx") ? "ja" : "en";
}

function remarkCodeComments() {
  return (tree: Root, file: File) => {
    if (toLocale(file) === "en") {
      return;
    }

    for (const node of tree.children) {
      if (node.type === "code") {
        node.value = node.value.replaceAll(/\/\/ .+(?:\n\s*\/\/ .+)*/gu, translateComment);
      }
    }
  };
}

const PREDICTED = " predicted";

function markPredictedLines(code: string): string {
  const marked = code.replace(/^(?<indent> *)optimistic: .+?^\k<indent>\},$/msu, (lines) => {
    return `// [!code highlight:${lines.split("\n").length}]\n${lines}`;
  });

  if (marked === code) {
    throw new Error(`no optimistic callback in the example:\n${code}`);
  }

  return marked;
}

function remarkCodeSource() {
  return (tree: Root, file: File) => {
    for (const node of tree.children) {
      if (node.type === "code") {
        const meta = node.meta?.replace(PREDICTED, "");
        const info = [node.lang, meta].filter(Boolean).join(" ");
        replaceSource(file, node, `\`\`\`${info}\n${node.value}\n\`\`\``, "markdown");

        if (node.meta?.includes(PREDICTED) === true) {
          node.meta = meta;
          node.value = markPredictedLines(node.value);
        }
      }
    }
  };
}

function remarkFigureSource() {
  return (tree: Root, file: File) => {
    const locale = toLocale(file);

    for (const node of tree.children) {
      if (node.type === "mdxJsxFlowElement") {
        const figure = figures.get(node.name ?? "");

        if (figure !== undefined) {
          replaceSource(file, node, figure.toMarkdown(locale), "markdown");

          const content = figure.toSearchText?.(locale);
          const contents = content === undefined ? [] : [{ heading: undefined, content }];
          node.data = { ...node.data, structuredData: { contents } };
        }
      }
    }
  };
}

function toRow(cells: readonly string[]): string {
  const escaped = cells.map((cell) => {
    return cell.replaceAll("|", String.raw`\|`);
  });

  return `| ${escaped.join(" | ")} |`;
}

function toTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const separator = headers.map(() => {
    return "---";
  });

  return [headers, separator, ...rows].map(toRow).join("\n");
}

function localize(text: Text, locale: Locale): string {
  return locale === "en" ? text.en : text.ja.replaceAll("](/", "](/ja/");
}

async function toTypeRows(
  name: string,
  rows: Readonly<Record<string, Text>>,
  locale: Locale
): Promise<string> {
  const [doc] = await generator.generateTypeTable({
    path: "src/api/tables.ts",
    name: "Table",
    type: `type Of<Input, Data, Page, PageParam> = Tables<Input, Data, Page, PageParam>["${name}"];
export type Table<Input, Data, Page, PageParam> = Of<Input, Data, Page, PageParam>;`,
  });

  return toTable(
    HEADERS[locale],
    Object.entries(rows).map(([key, text]) => {
      const entry = doc?.entries.find((candidate) => {
        return candidate.name === key;
      });

      if (entry === undefined) {
        throw new Error(`${name} has no property named ${key}`);
      }

      return [
        `\`${key}${entry.required ? "" : "?"}\``,
        `\`${entry.type.replaceAll(/\s+/gu, " ")}\``,
        localize(text, locale),
      ];
    })
  );
}

function isRoot(node: { readonly type: string }): node is Root {
  return node.type === "root";
}

function toApiName(node: RootContent): string | undefined {
  if (node.type !== "mdxJsxFlowElement" || node.name !== "api") {
    return undefined;
  }

  const value = node.attributes[0]?.value;

  return (
    NAMES.find((name) => {
      return name === value;
    }) ?? JSON.stringify(value)
  );
}

async function toApiMarkdown(name: string, locale: Locale): Promise<string> {
  const call = CALLS.get(name);

  if (call !== undefined) {
    return `### \`${call.call}\`\n\n${localize(call, locale)}`;
  }

  const rows = TABLES.get(name);

  if (rows === undefined) {
    throw new Error(`unknown <api>: ${name}`);
  }

  return await toTypeRows(name, rows, locale);
}

function withProperties(node: RootContent, name: string): RootContent {
  if (node.type === "heading") {
    return { ...node, data: { hProperties: { id: name.toLowerCase().replace(".", "-") } } };
  }

  return node.type === "table"
    ? { ...node, data: { hProperties: { className: ["api-table"] } } }
    : node;
}

function remarkApi(this: Parser) {
  const toNodes = (markdown: string): readonly RootContent[] => {
    const root = this.parse(markdown);

    return isRoot(root) ? root.children : [];
  };

  return async (tree: Root, file: File) => {
    const locale = toLocale(file);
    const names = new Set(tree.children.map(toApiName));

    const missing = NAMES.filter((name) => {
      return !names.has(name);
    });

    if (names.size > 1 && missing.length > 0) {
      throw new Error(`${file.path} has no <api> for ${missing.join(", ")}`);
    }

    const children = await Promise.all(
      tree.children.map(async (node) => {
        const name = toApiName(node);

        if (name === undefined) {
          return [node];
        }

        const markdown = await toApiMarkdown(name, locale);

        const nodes = toNodes(markdown).map((child) => {
          return withProperties(child, name);
        });

        embedSource(file, node, markdown, nodes);

        return nodes;
      })
    );

    tree.children = children.flat();
  };
}

function visit(node: Nodes, visitor: (node: Nodes) => void) {
  visitor(node);

  if ("children" in node) {
    for (const child of node.children) {
      visit(child, visitor);
    }
  }
}

function remarkNoBreakSpaces() {
  return (tree: Root, file: File) => {
    const isJapanese = toLocale(file) === "ja";

    visit(tree, (node) => {
      if (node.type === "inlineCode") {
        node.value = node.value.replaceAll(/(?<=\{) | (?=\})/gu, "\u{A0}");
      } else if (node.type === "text" && isJapanese) {
        // `word-break: auto-phrase` still breaks at a space, which would start a line with a particle.
        node.value = node.value.replaceAll(/ (?=\p{Script=Hiragana})/gu, "\u{A0}");
      }
    });
  };
}

export const remarkPlugins = [
  remarkImportPaths,
  remarkCodeComments,
  remarkCodeSource,
  remarkFigureSource,
  remarkApi,
  remarkNoBreakSpaces,
];
