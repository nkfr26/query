import { createTestClient } from "../../support/client.ts";
import { addTodo, todoQueries } from "./todos.ts";

const client = createTestClient();

await client.query(todoQueries.detail(1));

await client.mutate(addTodo, { input: "Do Laundry" });
