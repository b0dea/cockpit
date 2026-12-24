---
name: verify-workflow
description: Use when validating this repository's build-beside workflow.
targets: ["*"]
claudecode:
  allowed-tools: [Bash]
codexcli:
  dependencies:
    tools: [{ type: executable, value: cockpit, description: Runs accepted cockpit CLI primitives. }]
opencode:
  allowed-tools: [bash]
---

# Verify workflow

Use `Bash` in Claude Code, `shell` in Codex CLI, or `bash` in OpenCode.
Run `make verify`, then `./node_modules/@b00dea/cockpit/bin/cockpit.mjs check --config cockpit.toml`;
do not release or deploy.
