import { createServerFn } from "@tanstack/react-start";
import { staticFunctionMiddleware } from "@tanstack/start-static-server-functions";
import { highlightHast } from "fumadocs-core/highlight";

type HastNode = Awaited<ReturnType<typeof highlightHast>>["children"][number];

const marks = ["loading", "loaded", "optimistic"] as const;

export type Mark = (typeof marks)[number];

function readSource(source: string) {
  const region = /\/\/ #region item-list\n(?<code>.+)\n\/\/ #endregion item-list/su.exec(source);
  const lines: string[] = [];
  const lineMarks: (Mark | undefined)[] = [];
  const closed = new Set<Mark>();
  let current: Mark | undefined;

  for (const line of region?.groups?.["code"]?.split("\n") ?? []) {
    if (/\/\/ #(?:end)?region /u.test(line)) {
      if (current !== undefined && line.includes(`#endregion ${current}`)) {
        closed.add(current);
      }

      current = marks.find((mark) => {
        return line.includes(`#region ${mark}`);
      });
    } else {
      lines.push(line);
      lineMarks.push(current);
    }
  }

  const missing = marks.filter((mark) => {
    return !closed.has(mark);
  });

  if (missing.length > 0) {
    throw new Error(`item-list.tsx has no complete #region for ${missing.join(", ")}`);
  }

  return { code: lines.join("\n"), lineMarks };
}

function getElements(node: HastNode | undefined) {
  if (node?.type !== "element") {
    return [];
  }

  return node.children.filter((child) => {
    return child.type === "element";
  });
}

function toToken(node: HastNode, id: number) {
  const [child] = node.type === "element" ? node.children : [];
  const style = node.type === "element" ? String(node.properties.style) : "";
  const light = /--shiki-light:(?<color>#\w+)/u.exec(style)?.groups?.["color"] ?? "";
  const dark = /--shiki-dark:(?<color>#\w+)/u.exec(style)?.groups?.["color"] ?? "";

  return { id, text: child?.type === "text" ? child.value : "", light, dark };
}

export const loadCode = createServerFn({ method: "GET" })
  .middleware([staticFunctionMiddleware])
  .handler(async () => {
    const { default: source } = await import("./item-list.tsx?raw");
    const { code, lineMarks } = readSource(source);
    const root = await highlightHast(code, { lang: "tsx" });

    const pre = root.children.find((node) => {
      return node.type === "element";
    });

    return getElements(getElements(pre)[0]).map((line, id) => {
      const tokens = line.children.map(toToken);

      const text = tokens
        .map((token) => {
          return token.text;
        })
        .join("");

      return { id, text, tokens, mark: lineMarks[id] };
    });
  });

export type CodeLine = Awaited<ReturnType<typeof loadCode>>[number];
