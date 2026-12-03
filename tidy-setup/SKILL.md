---
name: tidy-setup
description: >-
  Audit coding-agent instructions, rules, and installed skills for conflicts,
  stale references, shadowing, outdated workarounds, and recurring session
  friction. Use after switching models, when an agent repeats corrected
  mistakes or hits false refusals, or when rules and skills have accumulated
  across project and user config.
license: CC-BY-4.0
---

# Tidy Setup

Audit your coding-agent configuration—instruction files, rules, and installed skills—and surface concrete deletions and fixes. Stay strictly read-only during the audit: never edit, delete, or unlink files without explicit approval.

## Audit passes

Run all three passes before recommending changes.

### 1. Instructions and rules

Discover active project-level and user-level instruction and rule files for the current environment (for example: `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.cursorrules`, and `.agents/`, `.claude/`, `.cursor/`, or `~/.gemini/` rule directories). Flag:

- **Contradictions and cross-tool drift:** Conflicting directives (e.g., "ask before editing" vs. "fix proactively") or global rules present in one config file and silently missing from a mirrored one. Distinguish intentional local overrides—a project rule explicitly narrowing a global default is fine.
- **Stale references:** Paths, scripts, CLI flags, tools, or skills referenced in instructions that no longer exist. Verify on disk; never guess.
- **Duplicates:** Rules repeated across files or sections.
- **Outdated workarounds:** Hardcoded legacy model names, rigid formatting rituals, or micromanagement checklists that add noise or cause friction without clear current value.

### 2. Installed skills

Inventory discovered project-level and user-level skill directories (for example: `.agents/skills/`, `~/.agents/skills/`, and tool-specific skill folders). Flag:

- **Broken symlinks** or unreadable skill files.
- **Unintended shadowing:** Same-named skills in multiple locations. Inspect diffs before flagging so intentional environment-specific variants are not mistaken for accidental drift.
- **Overlapping triggers:** Multiple skills whose descriptions compete for the same tasks.
- **Dead weight:** Unused or oversized skill packs consuming startup context budget.

### 3. Session history (read-only, when accessible)

Inspect recent substantial human sessions from local transcripts if readable (skip tiny automated or subagent logs so the sample reflects real operator turns). Look for:

- Recurring operator corrections (*"stop doing X"*, *"don't..."*, *"I didn't ask for that"*).
- False refusals, unnecessary blocks, or blind retry/polling loops.
- Installed skills with zero invocations across the sampled window.

Trace each pattern back to the specific offending rule, skill, or missing boundary (`file:line`). If session logs are absent or unreadable, state `logs: unavailable` and do not infer or invent friction. Never claim a skill is "never used" outside the exact window sampled.

## Prioritization rules

- **Rank by operational leverage:** Active contradictions, log-evidenced friction, and unintended shadowing first; stale references, outdated workarounds, and dead weight second.
- **Bias toward subtraction:** Prefer `DELETE` or `RELAX` over adding new rules or exception clauses. Never solve instruction bloat by adding more instructions.
- **Skip noise:** Omit style nits, speculative improvements, and empty report sections. Note that an absence of recent complaints does not prove a rule is useful.

## Report format

Return one concise report, then stop and wait for approval:

- **Status:** `CONFLICTS_FOUND` | `NEEDS_PRUNING` | `CLEAN` | `UNKNOWN` (use `UNKNOWN` only if neither instructions nor skills could be inspected), followed by a one-line scope summary (files checked, skill roots checked, and session window or `logs: unavailable`).
- **Findings (top 3–8 highest-leverage hits):** For each finding, include:
  - Category (`CONTRADICTION`, `LOG_FRICTION`, `SHADOWING`, `STALE_REF`, `OUTDATED_WORKAROUND`, or `DEAD_WEIGHT`) and recommended action (`DELETE`, `RELAX`, `MERGE`, `FIX`, or `KEEP`).
  - Evidence: exact `file:line`, skill path, or brief verbatim log quote.
  - Why it hurts (one sentence).
  - Exact proposed change (one-line diff, removal command, or verification test).
- **Trial-removal candidates (optional, 1–3 items):** Rules or skills that appear to be legacy workarounds, paired with a low-cost test (remove or disable for a few sessions and see whether the problem actually recurs).
- **Next step:** Ask for explicit approval before applying any edit or removal.

---

Adapted from [`clean-your-room`](https://github.com/GauravAlbal/agent-skills/blob/main/clean-your-room/SKILL.md) by Gaurav Albal, rewritten for clarity and model/tool agnosticism. Licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) (see [LICENSE.md](./LICENSE.md)).
