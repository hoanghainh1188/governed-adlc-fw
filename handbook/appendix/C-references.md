# Appendix C. References

> Status: **Draft 0.1**, awaiting approval · Readers: Everyone
> Reading time: about 5 minutes

This appendix lists the key internal documents of this repository and the external laws, standards, and open-source technologies that the framework relies on.

---

## 1. Internal repository documents

### Handbook (`handbook/`)
- **Introduction:** [Contents](../00-introduction/01-contents.md), [Glossary](../00-introduction/02-glossary.md), [What is Agentic SDLC](../00-introduction/03-what-is-agentic-sdlc.md), [Core principles](../00-introduction/04-core-principles.md), [Canonical codes](../00-introduction/05-codes.md), [Writing style](../00-introduction/06-writing-style.md).
- **Part I — Policy (Chapters 1–9):** [Ch.1 Executive summary](../01-policy/ch01-executive-summary.md) through [Ch.9 Adoption roadmap](../01-policy/ch09-adoption-roadmap.md).
- **Part II — Playbook (Chapters 10–20):** [Ch.10 Framework and gates](../02-playbook/ch10-framework-and-gates.md) through [Ch.20 Agent and model lifecycle](../02-playbook/ch20-agent-and-model-lifecycle.md).
- **Part III — Templates (`T1–T18`):** Intent record (`T1`), PR AI disclosure (`T2`), review checklists (`T3–T4`), RACI (`T5`), agent permissions (`T6`), contract/NDA checklist (`T7`), pilot report (`T8`), incident record (`T9`), gate checklist (`T10`), OpenBao runbook (`T11`), ADR (`T12`), task plan (`T13`), release record (`T14`), remediation record (`T15`), escalation record (`T16`), readiness assessment (`T17`), change proposal (`T18`).

### Platform & Design (`design/`, `platform/`)
- **Architecture & Scope:** [D-01 Build vs Buy](../../design/D-01-build-vs-buy.md), [D-02 Scope](../../design/D-02-mvp-scope.md), [D-03 Architecture](../../design/D-03-mvp-architecture.md), [D-05 Data model](../../design/D-05-data-model.md), [D-07 Model & token management](../../design/D-07-model-and-token-management.md), [Design index & ADRs](../../design/README.md).
- **User & Operator Guides:** [Platform in 5 minutes](../../platform/PLATFORM-IN-5-MINUTES.md), [User guide](../../platform/USER-GUIDE.md), [Rollout guide](../../platform/ROLLOUT-GUIDE.md), [Deployment guide](../../platform/deploy/README.md), [Community trial guide](../../TRIAL.md).

---

## 2. External laws and regulations

> See [Chapter 7](../01-policy/ch07-compliance-and-standards.md) for how each instrument applies to our work.

- **Vietnam — Law on Artificial Intelligence (No. 134/2025/QH15)** (passed 2025-12-10, effective 2026-03-01): https://www.bakermckenzie.com/en/insight/publications/2026/02/vietnam-artificial-intelligence-law-foundation-and-outlook
- **Vietnam — Law on Personal Data Protection (No. 91/2025/QH15) & Decree 356/2025/ND-CP** (effective 2026-01-01): https://www.dfdl.com/insights/legal-and-tax-updates/vietnam-personal-data-protection-2026-what-foreign-organizations-need-to-know/
- **Japan — METI / MIC AI Guidelines for Business Ver 1.2** (issued 2026-03-31): https://vorplabs.com/ai-regulatory-updates/japan/2026-07/ai-promotion-act-basic-plan-business-guidance
- **Japan — AI Promotion Act & Responsible AI Overview (IBA):** https://www.ibanet.org/japan-emerging-framework-ai-legislation-guidelines
- **Japan — METI Checklist for AI Use and Development Contracts:** https://www.lexology.com/library/detail.aspx?g=6b261bcf-1a72-48dd-8992-ca09d72c7136

---

## 3. Technical and governance standards

- **ISO/IEC 42001:2023** (AI Management System): https://www.iso.org/standard/81230.html
- **NIST AI Risk Management Framework (AI RMF):** https://www.nist.gov/itl/ai-risk-management-framework
- **OWASP Top 10 for Agentic Applications:** https://genai.owasp.org/
- **DORA Software Delivery Performance Metrics:** https://dora.dev/
- **RFC 8785 — JSON Canonicalization Scheme (JCS)** (used for audit log hash chains): https://www.rfc-editor.org/rfc/rfc8785
- **W3C WebAuthn (Passkeys)** (used for dashboard step-up confirmation): https://www.w3.org/TR/webauthn-2/
- **OpenTelemetry (OTLP)** (used for platform and LLM trace pipelines): https://opentelemetry.io/
- **SPDX License List** (used for pre-G6 dependency license checks): https://spdx.org/licenses/

---

## 4. Core open-source components reused by the platform

All reused components permit commercial self-hosted use (see [D-01 Build vs Buy](../../design/D-01-build-vs-buy.md)):

| Component | Role | Project |
|---|---|---|
| **Temporal** | Durable G1–G8 workflow engine | https://temporal.io/ |
| **PostgreSQL** | Primary multi-tenant database (with Row-Level Security) | https://www.postgresql.org/ |
| **OpenBao** | Secrets management & Ed25519 Transit signing | https://openbao.org/ |
| **SeaweedFS** | S3-compatible object storage with WORM Object Lock | https://github.com/seaweedfs/seaweedfs |
| **Valkey** | Cache and rate limiting | https://valkey.io/ |
| **LiteLLM Proxy** | Model gateway, per-run virtual keys, and spend tracking | https://github.com/BerriAI/litellm |
| **Langfuse** | LLM and platform observability (OTLP) | https://langfuse.com/ |
| **OpenHands / OpenCode** | Pluggable AI coding agents in isolated sandboxes | https://github.com/All-Hands-AI/OpenHands · https://opencode.ai/ |
| **agentgateway** | Per-run isolated MCP tool gateway | https://agentgateway.dev/ |
| **Gitleaks** | Pre-G5 secret scanning on run diffs | https://github.com/gitleaks/gitleaks |
| **Verdaccio** | Local package registry proxy for air-gapped sandboxes | https://verdaccio.org/ |
| **Tree-sitter & pgvector** | Code symbol indexing and project document semantic search | https://tree-sitter.github.io/ · https://github.com/pgvector/pgvector |

---

## Version history

| Version | Date | Author | Notes |
|---|---|---|---|
| 0.0 | 2026-09-24 | — | Skeleton created |
| 0.1 | 2026-12-12 | Antigravity | First complete draft listing internal docs, laws, standards, and reused open-source components |
