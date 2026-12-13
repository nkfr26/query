---
description: Apply when writing stateful logic, or when code branches a lot or repeats a shape assumption across files.
metadata:
    github-path: plugins/pstack/skills/principle-model-the-domain
    github-ref: refs/tags/v0.9.185
    github-repo: https://github.com/michael-denyer/pstack-claude
    github-tree-sha: a518b86d4a0097014d617074f30461060ed4225d
name: principle-model-the-domain
user-invocable: false
---
# Model the Domain

Encode the domain in a data structure instead of scattering it across conditionals. The right structure makes invalid states unrepresentable and deletes branches.

Reach for a state machine instead of scattered booleans or phase checks, a typed model instead of loose parameters, a map, registry, or discriminated union instead of branching spread across files, a reducer instead of ad hoc mutations, and an index, queue, or normalized collection where the access pattern calls for it.

Do not force it. Keep boring code when the shape is clear, local, and unlikely to grow, and distrust an abstraction that adds indirection without removing branches or invalid states.

The sign that you skipped this: a feature that grows an if/else chain by one more branch, or a second boolean that must stay in sync with the first.
