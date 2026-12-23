---
name: configure-harness
description: Configure pi-harness and diagnose settings that fail to load or take effect. Use for Harness limits, model Presets, Fresh Subagent routing, Hooks, Shell approval, Capability, Codemode, or /btw settings.
---

# Configure Pi Harness

Use the configuration references from the same installed package as this skill. Resolve the package root two directories above this skill directory. Read the relevant section before editing; use the current field names, supported values, and defaults from that version.

## Locate the setting

| User goal | File and reference |
| --- | --- |
| Subagent limits and budgets, classifier or image models, Capability search or lazy schema, Shell preflight, Codemode sandbox limits, or `/btw` | `harness.json` with `"version": 1`. Read `../../docs/dev/harness-configuration.md` and `../../config/harness.json`. |
| Model, thinking level, tools, instructions, or per-branch Codemode mode | `presets.toml` with `version = 1` and `[presets.<name>]`. Read the model Preset section in `../../docs/dev/harness-configuration.md` and `../../config/presets.toml`. |
| Codemode classification or image generation | Set `classifier.models` or `image.models` in global `harness.json`. Check branch overrides with `load("classifier.models")` or `load("image.models")`; an empty array disables candidates. |
| Fresh Subagent roles and model candidates | `subagent-routing.toml` with `version = 4`. Read Fresh routing Presets in `../../docs/dev/harness-configuration.md` and `../../config/subagent-routing.toml`. Set `classifier.models` in global `harness.json`. Verify that candidate Presets and models exist. |
| Hooks and branch overrides | `hooks.toml` with `version = 1` and `[hooks.<id>]`, or the `hooks` table of a Preset. Read Hooks in `../../docs/dev/harness-configuration.md`. Use `/hooks` for branch muting. |
| Shell approvals and static rules | `shell.approval` in global `harness.json`. Read `../../docs/dev/shell-permissions.md` and the Harness configuration reference. Resolve relative `ruleFiles` from the directory of the defining config file. Use `/permissions` for the current branch mode. |
| Pi models and credentials, MCP, skills, or native Codemode `mode` and `inlineBudget` | Use Pi's native settings and commands. Check the installed Pi docs. A Harness Preset may override the native Codemode mode for its branch. |

## Apply and verify

1. Identify the intended workspace and Pi agent directory. Use the running Pi profile, including `--agent-dir` or `PI_CODING_AGENT_DIR` if set. Read the existing files for the requested settings. For a scoped change, check whether trusted project overrides are supported for that file and field. Do not copy package examples over existing settings.
2. Explain the exact file and scope, the effective change, and when it takes effect. Edit only the requested keys and keep unrelated settings. Use placeholders in examples; do not print credentials or notification URLs. If the request expands permissions or requires rewriting a live config or history format, confirm the effect with the user first.
3. Validate the syntax and the field values against the installed version. For an obsolete format, use the relevant offline migration documented in the package. Run its preview before applying changes. A syntax check alone does not prove the setting loaded or won precedence.
4. Check the effective result through the matching entry point. Use `/config reload` for standalone Hook files and Shell rule files; inspect the per-item result. Use `/reload` or a new root session for `harness.json` snapshots. Apply the intended Preset with `/preset NAME`; an edited Preset file does not update a previously applied branch snapshot. Fresh routing changes affect new Fresh agents. Check approval mode with `/permissions` and Hook behavior with `/hooks` or the corresponding read-only Harness RPC. Report what took effect, any remaining check, and the reload or reapply step if needed.
