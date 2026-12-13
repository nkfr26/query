---
description: Apply when two or more fixes that share one premise have failed the same gate. Write the premise down and test it directly before you write another fix that assumes it.
metadata:
    github-path: plugins/pstack/skills/principle-attack-the-premise
    github-ref: refs/tags/v0.9.185
    github-repo: https://github.com/michael-denyer/pstack-claude
    github-tree-sha: 0100a1ac7ae6aa10ea01b493e6d376c84b355c1d
name: principle-attack-the-premise
user-invocable: false
---
# Attack the Premise

When two or more fixes that share one premise have failed the same gate, suspect the premise, not the fixes.

- Write the premise down: the one sentence every failed fix assumed.
- Test it before the next fix. Find an observation that would come out differently if the premise were false, and make it. Look at how the failures are distributed, not only at how large they are.
- If the evidence contradicts the premise, look for what the failures share that it did not predict. If one part always lands on the losing side, change what puts it there instead of adding a mechanism that cleans up after it.

Do not start the next fix before the premise is written down and tested.
