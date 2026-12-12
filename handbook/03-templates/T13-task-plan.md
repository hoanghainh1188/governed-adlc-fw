# T13 Task plan for agents

> Status: **Draft 0.1**, awaiting approval

| Item | Value |
|---|---|
| Use when | After the ADR, before any agent run |
| Filled by | Person A (agents may draft) |
| Stored in | `.sdlc/plans/INT-YYYY-NNNN.yaml` on the default branch (or uploaded directly with `adlc plan submit <INT-…> --file <path>` for `low` risk, or `medium` when enabled in `oversight.uploaded_plan_risks`; `high` and `critical` always use the repository file) |
| Gate | G3 (plan approval), then G4 and G5 use it |
| Rules | [Chapter 12](../02-playbook/ch12-p2-analysis-and-design.md) §12.4, [Chapter 13](../02-playbook/ch13-p3-coding.md), [Chapter 19](../02-playbook/ch19-approval-queues.md#plan-file) |

---

## Template (plan schema version 1)

```yaml
plan:
  intent_id: INT-YYYY-NNNN
  change_flags: []             # optional: migration | breaking_contract | new_service_boundary |
                               # security_boundary | system_of_record | prod_infrastructure |
                               # core_business_rule | payment | personal_data | safety_function
  adr_refs: [ADR-NNNN]         # optional

tasks:
  - id: T1
    summary: <one line>
    owner_agent: coder         # optional, informative only
    depends_on: []
    input: <spec sections, files>
    output: <code, tests, docs>
    allowed_paths:             # G5 blocks anything else; never **, .github/**, .sdlc/**, or AGENTS.md
      - src/orders/**
      - test/orders/**
    tools: [file_editor, terminal]   # built-in: file_editor, task_tracker, terminal; register tools: tool:<key>
    environments: [sandbox]
    definition_of_done:
      - AC-3 and AC-4 have passing tests
      - lint and type check pass
    required_evidence: [unit_tests, security_scan]
    escalate_when:
      - a change outside allowed_paths is needed
      - the API contract must change
      - a new dependency is needed
      - the spec is unclear or conflicts with the code
    checkpoint: after each passing test run
```

> **Fields owned by the platform (refused if present in the file):** Do not put `approved_by`, `approved_at`, `risk_tier`, `data_class`, `autonomy_level`, `plan_version`, `spec_version` under `plan`, or `limits` under `tasks[]`. Approvals, risk tier, data class, version numbers, and run caps (`budget`, `max_iterations`, `max_minutes`) come from the platform and project configuration.

## Check before G3

- [ ] Every task links to acceptance criteria
- [ ] `change_flags` lists every sensitive change type that applies (or `[]` when none applies)
- [ ] `allowed_paths` are as narrow as possible
- [ ] Tools and environments are the minimum needed (`file_editor`, `task_tracker`, `terminal`, and approved `tool:<key>` entries only)
- [ ] Escalation conditions written
- [ ] The plan can be resumed after a failed task (checkpoints)

---

## Version history

| Version | Date | Author | Notes |
|---|---|---|---|
| 0.0 | 2026-09-24 | — | Skeleton |
| 0.1 | 2026-09-24 | Claude (draft) | First content |
| 0.2 | 2026-12-12 | Antigravity | Aligned with plan schema v1 (`parse.ts`, ADR-M40, ADR-M113): removed platform-owned keys (`approved_by`, `approved_at`, `risk_tier`, `data_class`, `autonomy_level`, `plan_version`, `spec_version`, `tasks[].limits`), added `change_flags`, updated `tools` to `AGENT_TOOLS` + `tool:<key>`, and noted uploaded plans for Low-risk intents |
