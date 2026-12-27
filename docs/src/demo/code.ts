import { createServerFn } from "@tanstack/react-start";
import { staticFunctionMiddleware } from "@tanstack/start-static-server-functions";
import { highlightHast } from "fumadocs-core/highlight";

type HastNode = Awaited<ReturnType<typeof highlightHast>>["children"][number];

const region = "// #region item-list\n";

// GitHub Light's red and green have less than WCAG AA's 4.5:1 contrast on a marked line.
const darkerColors = new Map([
  ["#d73a49", "#cf222e"],
  ["#22863a", "#116329"],
]);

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

  return {
    id,
    text: child?.type === "text" ? child.value : "",
    light: darkerColors.get(light) ?? light,
    dark,
  };
}

export const loadCode = createServerFn({ method: "GET" })
  .middleware([staticFunctionMiddleware])
  .handler(async () => {
    const [source = ""] = Object.values(
      import.meta.glob<string>("./item-list.tsx", { query: "?raw", import: "default", eager: true })
    );

    const start = source.indexOf(region) + region.length;
    const code = source.slice(start, source.indexOf("// #endregion")).trim();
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

      return { id, text, tokens };
    });
  });

export type CodeLine = Awaited<ReturnType<typeof loadCode>>[number];
