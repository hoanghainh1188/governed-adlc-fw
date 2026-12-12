# Appendix A. Commonly confused terms

> Status: **Draft 0.1**, awaiting approval · Readers: Everyone
> Reading time: about 5 minutes

Use this table when two terms sound close. For single definitions, read the [Glossary](../00-introduction/02-glossary.md) and the [Canonical codes](../00-introduction/05-codes.md).

---

## 1. Control and lifecycle terms

| Term A | Term B | Key difference |
|---|---|---|
| **Autonomy level (`L0–L4`)** | **Oversight mode (`HITL / HOTL / AUDIT`)** | Autonomy says **what** an agent may do (propose, run in sandbox, open a PR). Oversight says **how** a person participates at a gate (approve before, monitor with a block window, or sample after). |
| **Phase (`P1–P6`)** | **Gate (`G1–G8`)** | A phase is a stage of software delivery (Requirements, Design, Coding, Testing, Release, Operations). A gate is a mandatory checkpoint that controls entry to or exit from a phase. |
| **Phase (`P1–P6`)** | **Maturity Stage (`Stage A / B / C`)** | Phases apply to one change (intent). Maturity stages describe the whole team's readiness over time (Pilot, Hybrid, Target). |
| **Risk tier (`low / medium / high / critical`)** | **Business priority (`PRI-0…PRI-3`)** | Business priority says how urgent a change is. Risk tier says how much damage it could cause and how hard it is to undo. Priority is only one input to risk tier; urgent work never skips gates. |

## 2. Work artifacts and execution terms

| Term A | Term B | Key difference |
|---|---|---|
| **Intent (`INT-YYYY-NNNN`)** | **Agent run** | An intent is one complete change from G1 to G8. One intent can have several agent runs (for example after a CI failure at G6 or a request for changes at G7). |
| **Specification (G2)** | **Task plan (G3, T13)** | The specification defines **what** must be built and its acceptance criteria. The task plan defines **how** the agent will do it: which paths it may edit (`allowed_paths`), which tools it may use, and which `change_flags` apply. |
| **Task plan (T13)** | **Run Contract (G4)** | A human submits the task plan before G3. The platform builds and signs the Run Contract (Ed25519 via OpenBao Transit) at G4. The Run Contract binds the exact commit, agent, model, tools, and caps for one run. |
| **Repository plan (`plan_source: repo`)** | **Uploaded plan (`plan_source: uploaded`)** | A repository plan lives in `.sdlc/plans/<INT>.yaml` on the default branch (always required for `high` and `critical` risk). An uploaded plan is sent directly via `adlc plan submit --file` without a plan PR (allowed for `low` risk by default, or `medium` when enabled in `oversight.uploaded_plan_risks`). |
| **Proposal (`L1`)** | **Pull request (`L2`)** | At `L1` (`high` risk), the agent produces a diff patch stored as evidence (`succeeded_proposal_only`); nothing is pushed to GitHub. At `L2` (`low` / `medium` risk), the runner pushes an `agent/INT-…` branch after G5 and the worker opens a pull request. |

## 3. Roles and accountability terms

| Term A | Term B | Key difference |
|---|---|---|
| **Person A** | **Person B** | Person A owns the intent, writes specs/plans, and guides the agent. Person B is the independent reviewer and approver at G3, G7, and G8. Rule M21 forbids one person from holding both roles on the same project. |
| **Producer** | **Approver** | A producer is anyone (human or agent) who created the intent, submitted the plan, triggered the run, or authored a commit in the PR. A producer can never approve that same output at G3, G7, or G8. |
| **Person B** | **Second Approver** | Person B is the primary independent approver. A Second Approver is a different person required alongside Person B for dual approval at G7 (for flagged changes such as migrations, payments, personal data) or at G7/G8 for `critical` risk. |

## 4. Timing, containment, and evidence terms

| Term A | Term B | Key difference |
|---|---|---|
| **HOTL block window** | **HITL gate deadline** | A HOTL block window (default 4 working hours, configurable per gate via `oversight.hotl_block_window_by_gate`) is the period during which a person can still block a gate that the platform passed automatically. A HITL gate deadline (default 1 working day) is the time limit before a waiting human gate raises an overdue escalation. |
| **Escalation** | **Kill switch (`/kill`)** | An escalation is a tracked governance record with SLA timers (`acknowledge` and `resolve`) that routes a problem to an owner, backup, or governance. The kill switch is an immediate containment action that stops a running agent, revokes its model key, and opens a technical escalation. |
| **Escalation** | **Break-glass** | An escalation slows down or freezes work when something goes wrong. Break-glass is an audited, time-boxed emergency grant (1–8 hours) for a production P0 incident that removes waiting (`runner_priority`, `budget`, `hotl_window_skip`) while keeping G1, G4, G6, G7, and G8 intact. |
| **Evidence Pack** | **Audit Log** | The Evidence Pack is an exportable, sealed bundle (JSON + Markdown + AI disclosure) for one intent at G8, retained for at least 180 days in SeaweedFS. The Audit Log is a per-tenant, append-only PostgreSQL table with a SHA-256 hash chain (RFC 8785) anchored daily to a COMPLIANCE bucket and retained for at least 2 years. |
| **Agent instructions (`AGENTS.md`)** | **Agent memory (`.sdlc/memory/`)** | `AGENTS.md` holds pinned rules checked by hash before every run; an agent may never edit it. Agent memory holds human-approved project notes read across runs (when `memory.mode` is `read` or `read_propose`). |
| **Agent memory** | **Lessons (`/lesson`)** | Agent memory is context fed to agents during runs. Lessons are human reflections recorded at G8 (within `learning.lesson_window_days`) to improve team processes, configs, or `AGENTS.md` through later intents. |

---

## Version history

| Version | Date | Author | Notes |
|---|---|---|---|
| 0.0 | 2026-09-24 | — | Skeleton created |
| 0.1 | 2026-12-12 | Antigravity | First complete draft covering control, artifacts, roles, timing, containment, and evidence terms |
