---
description: Apply when integrating a new requirement into an existing design.
metadata:
    github-path: plugins/pstack/skills/principle-redesign-from-first-principles
    github-ref: refs/tags/v0.9.185
    github-repo: https://github.com/michael-denyer/pstack-claude
    github-tree-sha: 1a1046b9db93c40e394b7a47dde25aaecb254342
name: principle-redesign-from-first-principles
user-invocable: false
---
# Redesign From First Principles

When integrating a change, don't bolt it onto the existing design. Redesign as if the requirement had been a foundational assumption from the start.

- Read all affected files and understand the current design
- Ask: "if we were writing this from scratch with this new requirement, what would we build?"
- Propagate the change through every reference: types, docs, examples, rationale sections
- Think about the whole redesign, then deliver it incrementally

This is the method for preserving option value when integrating changes into an existing design.
