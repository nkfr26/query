# Agent skills

The maintainer installs `pstack` and `yomiyasu` in user scope rather than committing them to this repository.

## Claude Code

Install both plugins in user scope:

```bash
claude plugin install pstack --marketplace michael-denyer/pstack-claude --scope user
claude plugin install yomiyasu --marketplace nanaism/yomiyasu --scope user
```

Update both plugins:

```bash
claude plugin marketplace update pstack-claude
claude plugin marketplace update yomiyasu
claude plugin update pstack@pstack-claude --scope user
claude plugin update yomiyasu@yomiyasu --scope user
```

## Antigravity and other agents

Install the skills into `~/.agents/skills`:

```bash
gh skill install michael-denyer/pstack-claude --all --agent universal --scope user
gh skill install nanaism/yomiyasu --all --agent universal --scope user
```

Update the installed skills with `gh skill`:

```bash
gh skill update --all
```

Antigravity does not read `~/.agents/skills` by default. Add `~/.agents/skills` to `~/.gemini/config/skills.json`:

```json
{ "entries": [{ "path": "~/.agents/skills" }] }
```
