import { index, route } from "@react-router/dev/routes";
import type { RouteConfig } from "@react-router/dev/routes";

export default [
  index("routes/index.tsx"),
  route("api/todos/:id", "routes/api.todos.$id.ts"),
] satisfies RouteConfig;
