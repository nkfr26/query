<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Imports

Import `defineConfig` from `vite-plus` in `vite.config.ts`. Import test APIs from `vite-plus/test`, for example `import { describe, expect, it } from 'vite-plus/test'`, not from `vitest`. A single `vite-plus` install provides them.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+ release. Add a tool name to select part of the graph. For example, run `vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use `vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->

<!-- BEGIN @tanstack/oracles (template 4) -->

## Oracle tests

This repository tests its design with `@tanstack/oracles`. An oracle captures the code's design as laws and enforces them against an independent model. Work oracle first, production second.

**Who owns what.** The laws belong to the people who maintain this repository: what the code promises, the authority for each promise, and its limits. Propose a law, but do not adopt or change one without their approval. The production code that the oracles own is yours. Whenever you change it, do a good job, not a minimal or lazy one: the fast, small, elegant version, as an optimizing compiler for the oracle would write it. Anything that keeps every oracle passing is allowed, so a big refactor is fine when it makes the code better; the oracle is the review. Keep it in proportion to the task: improve the code the work touches, and when you see a larger win elsewhere, offer it instead of turning the task into a long optimization project.

**How the work goes.**

- **Probe first.** Before you propose anything, call the real code with small scripts and show what they print. Every law and every finding comes with a probe that can be rerun.
- **Propose the laws, then build only the approved ones.** Each law is a "For every …" sentence with where its promise is written: the docs, a test, or a maintainer's decision. A question nobody has decided is fine: state it as a limit.
- **Red first, like TDD, but the oracle goes red.** A bug becomes a law and a history that fail on the unchanged code. Then fix production at once, and show the run going green.
- **Never weaken or quarantine an oracle:** no skip, no `test.fails`, no loosened expectation, no switch that turns a check off.
- **Build the strongest model the laws need.** Compare every observable result they speak about. The model states the rule a user relies on, never the code's algorithm, even when the docs describe that algorithm. Give each law a calibration: a wrong answer the check must reject.
- **Run the oracles only through the gap check, never Vitest alone.** It prints each test file's result first, then each gap as it is judged, and ends with one `oracle-gaps: done` line. A run can take minutes: start it in the background with output to a log at a path of its own (never a fixed path under `/tmp`), and read the new lines every few seconds, acting on a failure first. Stop a run only by the process ID you recorded, never by name.
- **Green is not done.** A gap is a change to the owned code that no law notices. There are no equivalent mutants: never call one equivalent. Widen the histories or the check until the oracle sees it, and keep going until a bug or a design question turns up.
- **Report classes of bugs:** the rule broken, and the measured share of generated inputs that break it. Never call one minor.

**Skills.**

- To explore an area of the code (or the whole repository), find where an oracle would help, or propose a new one, read `node_modules/@tanstack/oracles/skills/oracles-explore/SKILL.md` in full and follow it.
- Before you create or change an oracle, or change production code that an oracle owns, read `node_modules/@tanstack/oracles/skills/oracles-design/SKILL.md` in full and follow it.
- Before you review oracle work, read `node_modules/@tanstack/oracles/skills/oracles-review/SKILL.md` in full.
- Before you act on review findings, read `node_modules/@tanstack/oracles/skills/oracles-evaluate-review/SKILL.md` in full.
- Lint each oracle file and each changed production file after you edit it. Fix every report. Do not disable a rule.
- Typecheck each oracle file after you edit it (Vitest strips types without checking them).
- Oracle files: `tests/**/*.oracle.test.{ts,tsx}`. Gap check: `node_modules/.bin/oracle-gaps --package . --config vitest.oracle.config.ts --source src/<path>.ts --seed <n> --no-store`.

<!-- END @tanstack/oracles -->

### Repository-specific oracle notes

- **Gap check.** Run `vp run oracle:gaps --source src/<path>.ts --seed <n>`. The script passes `vitest.oracle.config.ts`, because `oracle-gaps` refuses a config that defines `test.projects`.
- **Lint and typecheck.** `vp check` does both. `@tanstack/eslint-plugin-oracles` cannot run here, because `typescript-eslint` does not support TypeScript 7. Disable a lint rule only when TypeScript, React, or a vendor forces the code, and give the reason in a comment.
- **React oracle files.** Start every `tests/react/*.oracle.test.tsx` file with `// @vitest-environment happy-dom`, because the gap check runs in Node by default. Record render observations in `useLayoutEffect`, not during render, because `vp test` also runs these files through React Compiler.

## Where the design lives

- **Usage.** `docs/content/`. Each page is in English (`<page>.mdx`) and Japanese (`<page>.ja.mdx`), so change both. Code blocks come from `examples/` and `tests/` through `<include>`, and a missing region fails the docs build. Run `vp run docs:build` after you change a page or an included file.
- **Behavior.** The laws in the oracles. Each law's `authority` gives the reason. Add the history of a bug to the oracle that owns the code.
- **Order of concurrent steps.** The models in `tests/tla/`. Run them with `vp run tla`, or `vp run tla <file>` for one. Only the `direct-*` models import `src/`. The others are written by hand and still pass when `src/` changes, so update them when you change the cache lifecycle, hydration, fetching notifications, infinite pagination, optimistic updates, or SSR transfer.

## Naming

- **Public names.** Use TanStack Query's name for the same concept, such as `staleTime`, `signal`, and `pageParam`. Leave out `Query`, `Mutation`, and `Data` where the caller already shows them: `client.set`, not `setQueryData`, and `fn`, not `queryFn`. Use `input`, not `variables`, because it is one value.
- **Cache targets.** Name a parameter `scope` if it takes any tier, `definition` if it takes a definition, and `entry` if it takes one entry.
- **Callback arguments.** Pass the main value first and the rest in one last object: `(input, { signal })`. Without a main value, pass one object: `({ input, data })`.
- **Options.** Give an option the same name on the client, the definition, and the entry.
- **Internal names.** Take the name from code that does the same job in TanStack Query, then fate or React. End the name of a property that is not public with `_`, because the build shortens only those (`mangleProps` in `vite.config.ts`). Keep SSR payload fields short, because nothing shortens them.
