# Appendix D. Presentation outline

> Status: **Draft 0.1**, awaiting approval · Readers: Leadership, PM / BrSE, Tech leads (presenters)
> Reading time: about 5 minutes · Presentation length: 20–30 minutes (12 slides)

Use this outline to introduce the **Governed Agentic SDLC Framework** to company leadership, delivery teams, or Japanese clients. Adapt the depth of Slides 7–9 depending on whether the audience is business or engineering.

---

## Slide-by-slide outline

| # | Slide title | Key message (one sentence) | Visual / Asset |
|---|---|---|---|
| **1** | **Title: AI in Software Delivery Without Losing Control** | How we let AI coding agents deliver real work while keeping human accountability, security, and verifiable evidence. | Framework banner (`README.md`) |
| **2** | **The Problem** | Unmanaged AI coding creates four risks: silent scope drift, leaked secrets or client data, unreviewed giant PRs, and zero audit trail for clients. | 4-quadrant risk card |
| **3** | **Our Answer: Handbook + Platform** | The Handbook defines *what must happen* (policies, 6 phases, 8 gates); the self-hosted Platform *enforces* it automatically every day. | 2-column table (`handbook/` + `platform/`) |
| **4** | **The 2+N Team Model** | Two human roles (**Person A** owns/guides, **Person B** reviews/approves) direct **N agents**; no producer ever approves their own output (Rule M21). | 2+N role diagram (`handbook/00-introduction/05-codes.md` §5) |
| **5** | **6 Phases & 8 Quality Gates (G1–G8)** | Every change (an Intent) passes G1–G8 from requirements and approved file scope to CI, human merge, and sealed release evidence. | [d1-overview-6-phases.svg](../../diagrams/svg/d1-overview-6-phases.svg) |
| **6** | **Risk-Based Oversight (L0–L4 × HITL / HOTL / AUDIT)** | Low-risk work moves fast with a block window (HOTL); High-risk work produces a proposal patch only (L1); Critical work never runs an agent (L0). | Gate × Risk matrix (`05-codes.md` §4) |
| **7** | **Two Repositories & Zero-Trust Sandboxes** | Your source code stays in your GitHub repo; agents run inside air-gapped Docker sandboxes with no GitHub access, no real LLM keys, and Gitleaks + dependency checks before PRs open. | [d14-two-repositories.svg](../../diagrams/svg/d14-two-repositories.svg) & [architecture-context.svg](../../assets/architecture-context.svg) |
| **8** | **Cost & Token Governance** | Every LLM call goes through LiteLLM with a per-run virtual key, 80% warning / 100% hard stop, and full cost reports per client, project, and intent. | Cost controller & Langfuse trace flow |
| **9** | **Tamper-Evident Audit & Sealed Evidence Packs** | Every gate decision is append-only with a SHA-256 hash chain (RFC 8785), anchored daily in WORM storage, and exported as a sealed Evidence Pack with AI Disclosure at G8. | Evidence Pack & Hash Chain diagram |
| **10** | **Compliance Ready (Vietnam & Japan)** | Built from day one to align with Vietnam AI Law & PDPL, Japan METI/MIC Guidelines Ver 1.2, NIST AI RMF, and OWASP Agentic Top 10. | Summary table from [Appendix B](B-standards-mapping.md) |
| **11** | **Live Demo / 5-Minute Walkthrough** | Show one intent moving through G1–G3, separation of duties (Rule M21), Dashboard passkey confirmation, and Evidence Pack generation (`pnpm demo:up`). | Live terminal / Dashboard (`adlc next`, `/dashboard/`) |
| **12** | **Adoption Roadmap (Stage A → B → C)** | Start with a 2-week pilot on one repository (`TRIAL.md`), measure DORA and agent efficiency (`adlc eval`, `adlc metrics agents`), and scale safely. | Adoption stages ([Ch.9](../01-policy/ch09-adoption-roadmap.md)) |

---

## Common questions from clients & leadership (Q&A prep)

1. **"Will our source code leave our GitHub repository or train public models?"**
   * No. The platform never keeps a working copy of your repository. `Project AI Record` enforces allowed data classes before G1, and `client_restricted` data is restricted to self-hosted models only (Rule M8).
2. **"Can an AI agent merge code or deploy to production by itself?"**
   * Never. Merging at G7 and approving production release at G8 are hard-coded as mandatory human decisions (Rules M2 and M3); the agent has no merge tool and no production credentials.
3. **"What if an agent gets stuck in a loop or spends too much?"**
   * Every run has strict iteration, time, and USD caps, automatic loop detection (3 identical calls), and an immediate Kill Switch (`/kill` or Dashboard with passkey) that revokes the run's virtual key at once.
4. **"How do we prove to auditors that a human actually reviewed the AI's work?"**
   * At G8, the platform exports a sealed Evidence Pack bound by SHA-256 hashes (spec, plan, diff, CI checks, human reviewer identities, AI disclosure), backed by an append-only audit hash chain.

---

## Version history

| Version | Date | Author | Notes |
|---|---|---|---|
| 0.0 | 2026-09-24 | — | Skeleton created |
| 0.1 | 2026-12-12 | Antigravity | First complete 12-slide presentation outline and Q&A guide |
