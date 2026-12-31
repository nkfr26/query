import type { LoaderFunctionArgs } from "react-router";

export function loader({ params }: LoaderFunctionArgs) {
  return Response.json({ id: Number(params["id"]), title: "Do Laundry", done: false });
}
