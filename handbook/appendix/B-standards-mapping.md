# Appendix B. Mapping to METI v1.2, NIST AI RMF, OWASP

> Status: **Draft 0.1**, awaiting approval · Readers: Leadership, PM / BrSE, Security reviewers
> Reading time: about 10 minutes
> **Note:** This mapping is an engineering and governance reference, not legal advice. See [Chapter 7](../01-policy/ch07-compliance-and-standards.md) for legal status and scope.

This appendix maps external AI governance and security frameworks to the concrete policies in this handbook and the technical controls enforced by the platform (`v0.18.0`).

---

## 1. METI / MIC AI Guidelines for Business Ver 1.2 (Japan, 2026-03-31)

| METI / MIC Principle | Expectation for AI & AI Agents | Handbook Policy | Platform Enforcement |
|---|---|---|---|
| **Human-centricity & Human judgement** | Humans remain accountable for important decisions; AI agents act within human-set boundaries. | [Ch.4](../01-policy/ch04-autonomy-oversight-and-permissions.md), [Ch.5](../01-policy/ch05-team-roles-and-accountability.md), [Codes §4](../00-introduction/05-codes.md) | Mandatory HITL at G1, G7 (merge by human only), and G8 (production release); Rule M21 separation of duties (`person_a ≠ person_b`). |
| **Safety** | Prevent unintended harm; limit blast radius; maintain emergency stop mechanisms. | [Ch.3](../01-policy/ch03-security-guardrails-and-client-data.md), [Ch.18](../02-playbook/ch18-timeouts-rollback-and-containment.md) | Risk-tiered autonomy caps (`L0` at Critical, `L1` at High); air-gapped Docker sandboxes; loop detection; Kill Switch (`/kill`); mandatory G5 scope/budget checks. |
| **Privacy & Data protection** | Protect personal data and client confidential data; prevent unauthorized leakage. | [Ch.2](../01-policy/ch02-ai-usage-policy.md), [Ch.3 §3.9](../01-policy/ch03-security-guardrails-and-client-data.md), [T7](../03-templates/T7-contract-nda-checklist.md) | `Project AI Record` checked before G1 and at G4; `prohibited` data class blocked; `client_restricted` restricted to self-hosted models (Rule M8); client data deletion (`H03`); zero client text in Temporal or append-only tables. |
| **Security** | Defend against misuse, tampering, secret exposure, and supply-chain risks. | [Ch.3](../01-policy/ch03-security-guardrails-and-client-data.md), [Ch.14](../02-playbook/ch14-p4-testing.md), [T11](../03-templates/T11-openbao-runbook.md) | OpenBao secrets + Ed25519 Run Contract signing; rootless Docker / AuthZ plugin; Gitleaks pre-G5 diff secret scan; pre-G6 dependency scan (`H02`); WebAuthn passkeys for dashboard decisions; PostgreSQL RLS (`H09`). |
| **Transparency** | Disclose AI involvement clearly to reviewers and clients. | [Ch.2 Rule 6](../01-policy/ch02-ai-usage-policy.md), [T2](../03-templates/T2-pull-request-ai-disclosure.md) | Platform auto-fills PR AI disclosure (T2) from verified run metadata; sealed Evidence Pack includes client AI disclosure note in the project's configured format. |
| **Accountability & Traceability** | Keep verifiable records of who approved what, when, and on what evidence. | [Ch.5](../01-policy/ch05-team-roles-and-accountability.md), [Ch.6](../01-policy/ch06-governance-escalation-and-incidents.md), [Ch.15](../02-playbook/ch15-p5-release.md) | Append-only PostgreSQL tables with RFC 8785 + SHA-256 hash chain; daily audit anchors in SeaweedFS COMPLIANCE bucket; sealed Evidence Packs retained ≥ 180 days with WORM object lock. |

---

## 2. NIST AI Risk Management Framework (AI RMF 1.0 & GenAI Profile)

| NIST Function | Core Activities | Handbook Coverage | Platform Enforcement |
|---|---|---|---|
| **GOVERN** | Establish policies, roles, risk tolerance, and accountability structures. | [Ch.1](../01-policy/ch01-executive-summary.md)–[Ch.6](../01-policy/ch06-governance-escalation-and-incidents.md), [Ch.9](../01-policy/ch09-adoption-roadmap.md) | Per-project YAML policy config with 37 un-overridable Mandatory Rules (`M1–M37`); 2+N role bindings; Agent Register & Tool Register with 3-month recertification (Rule M18). |
| **MAP** | Categorize context, data sensitivity, and risk before execution. | [Ch.11](../02-playbook/ch11-p1-requirements.md), [Ch.12](../02-playbook/ch12-p2-analysis-and-design.md), [T1](../03-templates/T1-intent-record.md), [T13](../03-templates/T13-task-plan.md) | G1 captures risk tier and data class; G2 verifies acceptance criteria; G3 captures `allowed_paths`, `tools`, and `change_flags` (triggering forced HITL or dual approval). |
| **MEASURE** | Evaluate agent performance, cost, waiting times, and security posture. | [Ch.8](../01-policy/ch08-metrics-budget-and-cost.md), [Ch.14](../02-playbook/ch14-p4-testing.md), [Ch.20](../02-playbook/ch20-agent-and-model-lifecycle.md) | Evaluation harness (`adlc eval`, server evaluation plans & reports); `adlc metrics gates`, `adlc metrics agents`, `adlc cost report`; LiteLLM + Langfuse OTLP telemetry; G6 CI & security findings checks. |
| **MANAGE** | Contain incidents, escalate breaches, and feed lessons back into operations. | [Ch.6](../01-policy/ch06-governance-escalation-and-incidents.md), [Ch.16](../02-playbook/ch16-p6-operations.md), [Ch.18](../02-playbook/ch18-timeouts-rollback-and-containment.md) | Escalation engine with working-calendar SLA clocks; automatic freeze on missed acknowledgement; Kill Switch; audited Break-Glass (`H08`); G8 Lessons (`/lesson`) learning loop. |

---

## 3. OWASP Top 10 for Agentic Applications (ASI01–ASI10)

| OWASP ID | Threat Category | Primary Mitigation in Governed ADLC Framework |
|---|---|---|
| **ASI01** | Agent Goal Hijack | Agent prompt separates untrusted data (plan task text, G7 review feedback) inside nonce-delimited blocks; `AGENTS.md` is hash-pinned before runs and protected from agent edits (G5 fails on `instructions_unpinned`). |
| **ASI02** | Tool Misuse & Exploitation | Least-privilege tool allow-list per run (`AGENT_TOOLS` + approved `tool:<key>`); isolated per-run MCP Gateway (`agentgateway`) with per-run call cap (`tools.max_calls_per_run`) and container resource limits. |
| **ASI03** | Identity & Privilege Abuse | Agents never hold real provider keys, GitHub App keys, or OpenBao credentials; single-use OpenBao wrapping tokens; per-run LiteLLM virtual keys revoked immediately on stop/kill; Runner enforces Git operations outside the sandbox. |
| **ASI04** | Agentic Supply Chain Vulnerabilities | Pre-G6 dependency check (`H02`) inspects newly added packages for disallowed SPDX licenses, install scripts, and typosquatting; all container images are pinned by SHA-256 digest and scanned with Trivy. |
| **ASI05** | Unexpected Code Execution | Air-gapped Docker sandboxes with `NoNewPrivs`, kernel cgroup limits, rootless Docker Engine / VM isolation, Docker AuthZ plugin (`H07`), and optional gVisor/Kata runtime (`H06`). |
| **ASI06** | Memory & Context Poisoning | Cross-run agent memory (`.sdlc/memory/`) is read-only unless explicitly approved by a non-producer (`adlc memory approve`); memory proposals go through a separate PR (`read_propose` requires L2, Rule M36). |
| **ASI07** | Insecure Inter-Agent Communication | Single-agent execution per run in v0.18; Control Plane communicates with Runner only via Temporal IDs and Ed25519-signed Run Contracts (`OpenBao Transit`) with short validity windows. |
| **ASI08** | Cascading Failures | Strict run caps (`default_max_iterations`, `default_max_duration_minutes`, `budget.stop_percent: 100`), loop detection (`identical_tool_calls_max: 3`, `no_progress_window_minutes`), and automatic intent freeze on breach (Rules M20, M22, M26). |
| **ASI09** | Human-Agent Trust Exploitation | Review size limit (`40` files / `1500` lines) forces HITL at G5 to prevent rubber-stamping giant diffs; mandatory PR AI disclosure (T2); WebAuthn passkey step-up for dashboard decisions; Rule M21 separation of duties. |
| **ASI10** | Rogue Agents | Agent Register lifecycle (`proposed / active / suspended / quarantined / retired`), 3-month recertification with evaluation gates, Kill Switch (`/kill`, `adlc run kill`), and tamper-evident audit hash chain. |

---

## 4. ISO/IEC 42001:2023 (Summary Alignment)

| ISO 42001 Clause | Topic | Framework Coverage |
|---|---|---|
| **Clauses 4–5** | Context, leadership, AI policy, roles | [Ch.1](../01-policy/ch01-executive-summary.md), [Ch.2](../01-policy/ch02-ai-usage-policy.md), [Ch.5](../01-policy/ch05-team-roles-and-accountability.md) |
| **Clause 6** | Risk assessment, objectives, planning | [Codes §3–§4](../00-introduction/05-codes.md), [Ch.4](../01-policy/ch04-autonomy-oversight-and-permissions.md), [Ch.8](../01-policy/ch08-metrics-budget-and-cost.md) |
| **Clause 7** | Resources, competence, documented info | [Ch.9](../01-policy/ch09-adoption-roadmap.md), [Templates T1–T18](../03-templates/), Evidence Packs & Audit Log |
| **Clause 8** | Operational planning and control | [Playbook Ch.10–Ch.20](../02-playbook/), Platform G1–G8 workflow |
| **Clauses 9–10** | Monitoring, evaluation, continual improvement | [Ch.6](../01-policy/ch06-governance-escalation-and-incidents.md), [Ch.8](../01-policy/ch08-metrics-budget-and-cost.md), Evaluation Harness, G8 Lessons |

---

## Version history

| Version | Date | Author | Notes |
|---|---|---|---|
| 0.0 | 2026-09-24 | — | Skeleton created |
| 0.1 | 2026-12-12 | Antigravity | First complete draft mapping METI/MIC Ver 1.2, NIST AI RMF, OWASP Agentic Top 10 (ASI01–ASI10), and ISO/IEC 42001:2023 |
