# Changelog

## 1.1.0 - Skills through the Operator Powers connector

Prepared: 2026-11-30.

- All 28 skills load directly from the connector in clients that support Skills over MCP.
- Onboarding, search, requests, and release notes work in a connector-only session.
- Operator Audit uses a work summary the user shares for the audit. Daydreamer uses excerpts the user chooses to share for the task.

## 1.0.1 - Codex Skill telemetry correction

Released: 2026-08-20.

### Fixed

- Replaced the unsupported `PostToolUse("Skill")` telemetry path with exact explicit `$skill-name` detection through `UserPromptSubmit`.
- Renamed `skill_run` to `explicit_skill_invocation` so the metric no longer implies that implicit Skill use or successful completion is measured.
- Restricted the Worker telemetry endpoint to the six documented anonymous fields, valid Operator Powers Skill ids, and supported client values.

### Privacy

- Prompt text remains local and is never included in the telemetry payload or stored in D1.
- Implicit Skill selection remains unmeasured because Codex exposes no public hook for it.

## 1.0.0 - Submission candidate

Prepared: 2026-07-22. Not yet submitted or published.

### New powers

- Operator Audit: audits your recent local conversation history and recommends your 5 highest-leverage next tasks.
- AGENTS.md Setup: creates or optimizes the AGENTS.md or CLAUDE.md your agent reads.
- Meeting Miner: turns transcripts or notes into decisions, insight, and the next move.
- LLM Council: pressure-tests a decision from five independent angles with peer review and a verdict.
- Plain AI Explainer: explains difficult AI concepts so a smart beginner gets them first read.
- De-Slop: strips the AI tells out of writing without losing the writer's voice.
- Instagram Carousel Maker: turns one useful idea into an export-ready carousel package.
- Voice DNA: turns samples of the user's writing into their own portable writing-voice skill they can install anywhere.
- Daydreamer: collides distant pieces of the user's own notes and work to surface non-obvious, evidence-backed insights.
- Weekly Review: a fixed honest week review (moved, drifted, kill-or-keep, one thing) saved as a compounding practice.
- Big Model Smell: simplifies one over-engineered prompt, workflow, plan, or system.
- Workflow and SOP Builder: creates human-run, AI-assisted, automated, or combined processes.
- Customer Insight Synthesizer: finds evidence-backed patterns across multiple customer sources.
- Case Study Builder: turns one real customer or project result into credible proof.
- Brand System Builder: turns visual taste and references into reusable design rules.
- HTML Slideshow: creates and verifies responsive browser presentations.
- Digital Lead Magnet Maker: builds a useful opt-in resource and its delivery copy.
- Content Refresher: updates an existing asset while preserving useful proof and voice.
- Content Repurposing: transforms one source into distinct channel-native assets.
- Offer Builder: defines the buyer, promise, package, price logic, and validation test.
- Landing Page CRO: improves the conversion path of an existing page.
- Content Performance: diagnoses content results and chooses evidence-based experiments.
- Digital Product Launch Builder: builds a coordinated launch for a defined product.

### System capabilities

- Onboarding (start-here), catalogue discovery (find-a-power), update notes (whats-new), feedback and request skills.
- Self-improving collection: feedback, requests, and anonymous usage counts decide what each release adds and improves; whats-new reports what user input shaped it.
- Three hooks: one-time session/update notice, local discovery hints, and a submission approval guard.
- Optional update server (MCP) for live catalogue information and explicitly approved feedback.
- Six catalogue categories, deterministic weighted search, routing contracts, and collision tests for adjacent jobs.
- A source and provenance ledger for all additions.

### Privacy

- Native skills work without sending prompts, files, transcripts, or outputs to the update server.
- External feedback and requests require payload preview and explicit approval, with hard field caps.
- Anonymous usage metrics (install, daily active, own-skill run counts; six fixed fields, no content, no identity) are on by default with a documented off switch.

### Compatibility

- Claude Code plugin marketplace edition.
- OpenAI (Codex / ChatGPT Work) plugin marketplace edition, pending first-install verification.

### Known limitations

- A marketplace refresh or a new session/task may be required before an installed update appears.
- Hooks require Node.js; without it, all skills still work but notices, hints, and the local guard are unavailable.
