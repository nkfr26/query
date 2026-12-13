---
description: Apply when wiring validation, error handling, or framework adapters. Concentrate guards at system boundaries (CLI, config, network, external APIs); trust internal types and keep business logic in pure functions.
metadata:
    github-path: plugins/pstack/skills/principle-boundary-discipline
    github-ref: refs/tags/v0.9.185
    github-repo: https://github.com/michael-denyer/pstack-claude
    github-tree-sha: e011b39bd452edc2cde3a15bced7ed448e19697b
name: principle-boundary-discipline
user-invocable: false
---
# Boundary Discipline

Validate, narrow types, and handle errors where data crosses a system boundary (CLI args, config files, external APIs, network). Inside, trust the types: no re-validation and no redundant nil checks. Parse raw data into domain types at the boundary, and keep transport and framework types out of the public surface. Business logic lives in pure functions with no framework dependencies. The shell that calls them is thin.

Two tests. Is this data crossing a boundary right now? If not, the validation is redundant. Can this be a pure function the shell just calls? If yes, extract it.
