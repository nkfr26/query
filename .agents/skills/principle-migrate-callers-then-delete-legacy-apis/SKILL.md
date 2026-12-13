---
description: Apply when introducing a new internal API while old callers still exist. Migrate callers and delete the old API in the same wave instead of preserving compatibility layers.
metadata:
    github-path: plugins/pstack/skills/principle-migrate-callers-then-delete-legacy-apis
    github-ref: refs/tags/v0.9.185
    github-repo: https://github.com/michael-denyer/pstack-claude
    github-tree-sha: ddc9205465a51f1faa8ed7755b9d9b07f8841e94
name: principle-migrate-callers-then-delete-legacy-apis
user-invocable: false
---
# Migrate Callers Then Delete Legacy APIs

- Update tests to assert the new contract, and delete tests that only protect pre-refactor implementation details

**When this applies:**
- No external users depend on backward compatibility
- The project can absorb coordinated breaking changes
- The new API is part of a simplification or refactor initiative
