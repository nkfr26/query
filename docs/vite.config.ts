import { globSync } from "node:fs";

import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { fumadocsMdx } from "fumadocs-mdx/vite";
import { defineConfig } from "vite-plus";

import { rehypePlugins } from "./src/lib/rehype-plugins.ts";
import { remarkPlugins } from "./src/lib/remark-plugins.ts";

const markdownPages = globSync("*.mdx", { cwd: "content" }).map((file) => {
  const name = file.replace(".mdx", ".md");

  return { path: name.endsWith(".ja.md") ? `/ja/${name.replace(".ja.md", ".md")}` : `/${name}` };
});

export default defineConfig({
  plugins: [
    fumadocsMdx({ globalOptions: { mdxOptions: { remarkPlugins, rehypePlugins } } }),
    tailwindcss(),
    tanstackStart({
      pages: [
        { path: "/" },
        { path: "/ja" },
        { path: "/search.json" },
        { path: "/llms.txt" },
        { path: "/llms-full.txt" },
        { path: "/404", prerender: { outputPath: "/404.html" } },
        { path: "/ja/404", prerender: { outputPath: "/ja/404.html" } },
        ...markdownPages,
      ],
      prerender: { enabled: true, crawlLinks: true, failOnError: true },
    }),
    react(),
  ],
});
