---
description: Fetch and summarize review comments from the active pull request
metadata:
    github-path: plugins/pstack/skills/get-pr-comments
    github-ref: refs/tags/v0.9.185
    github-repo: https://github.com/michael-denyer/pstack-claude
    github-tree-sha: 5664b99671eeabafef1159cdb663cb162ace770d
name: get-pr-comments
---
# Get PR comments

## Trigger

Need a concise, actionable summary of feedback on the active pull request.

## Workflow

1. Resolve the active PR for the current branch.
2. Fetch review comments and discussion comments.
3. Group feedback by severity and actionability.
4. Return a concise action list.

## Output

- Grouped feedback summary
- Action list ordered by priority
- Open questions that still need clarification
