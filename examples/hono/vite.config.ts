import devServer from "@hono/vite-dev-server";
import { defineConfig } from "vite-plus";

export default defineConfig({ plugins: [devServer({ entry: "src/server.tsx" })] });
