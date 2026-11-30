# Privacy

Plain-language summary: the skills run inside your own AI tool. Your prompts, files, transcripts, and outputs stay there. Only two things ever leave: anonymous usage counts (six fixed fields, described below, with an off switch), and feedback or request messages you explicitly wrote and approved after seeing them in full.

## What runs locally

- All bundled powers are instruction files executed by your own agent. They send nothing to us.
- The discovery hint hook reads your prompt in memory, checks it against the bundled catalogue, and discards it. Your prompt is never written to disk or sent anywhere.
- The session hook reads only the plugin's own release file and one small local state file.

## Anonymous usage metrics (and the off switch)

So the maker can see whether the plugin is being used and which powers people explicitly choose, the plugin sends small anonymous usage events: one when it is first activated in a supported local client after its hooks are trusted, at most one still-in-use ping per day, and one when a user explicitly invokes one of this plugin's powers with Codex's exact `$skill-name` syntax. Each event contains exactly six fields: a random install id (generated on your machine, linked to no identity), the event name, the power id (only this plugin's own skills, never any other tool), which client (Claude Code or Codex), your operating system name, and the plugin version. The payload shape is fixed in the open-source hook runner and the server rejects anything else, so your prompts, files, outputs, transcripts, and paths are structurally excluded, not just promised away.

These metrics are activation and exact explicit-invocation counts, not OpenAI Marketplace download or install totals and not total Skill usage. Codex does not currently expose a public hook for implicit Skill selection, so implicit usage is not measured. Clients with telemetry disabled, hooks not trusted, or surfaces that do not run local hooks (including some chat, mobile, and workspace surfaces) are not represented in the dashboard.

Explicit Skill invocation counts are kept per anonymous install id (which of this plugin's skills was explicitly selected, how many times, first and last invocation date). This does not prove that the Skill completed successfully. It maps to no identity: the install id is random, generated on your machine, and deleting the state file below starts a fresh one.

Metrics are on by default. To turn them off: ask your assistant to disable Operator Powers telemetry (it sets telemetry to false in the state file below), edit that file yourself, or set the OPERATOR_POWERS_NO_TELEMETRY environment variable. Everything works identically with metrics off.

## The one local file we keep

`~/.operator-powers/state.json` stores: the last plugin version you saw (so update notices appear once), whether first run completed, your hook and telemetry preferences, and the random anonymous install id. Prompts and outputs are prohibited from this file. Deleting it is always safe; the effects are seeing the welcome notice again and starting a fresh anonymous id.

## What the update server receives

When you use the connector, your client requests the skill list, skill identifiers, or file URIs to load the instructions. These requests do not run the installed plugin's telemetry hooks. Operator Audit uses the work summary you share for the current task and keeps it in the conversation.

Only explicit tool arguments, in exactly these cases:

- Live catalogue search: your search query.
- What's new: your installed version number.
- Feedback or requests: only the fields shown to you for approval, hard-capped at 1,000 characters of note text. The exact payload is displayed before anything is sent, and the server rejects any payload that changed after preview.

The service also receives the anonymous usage events described above. It stores no IP addresses at application level and requires no account or email; the country shown in aggregate metrics comes from Cloudflare's network edge, not from storing your address. Rate limiting uses a fingerprint that rotates daily and cannot be reversed into an address.

## Honest limitation

The approval flow is designed so the exact payload is shown to you before submission, and the server rejects payloads that changed after preparation. The server cannot itself verify that a human clicked approve; your AI tool's own tool-approval prompt is the enforcement layer. We recommend leaving host approval prompts ON for this server's write tools.

## Retention and deletion

- Feedback and requests: kept up to 12 months, deleted sooner on request.
- Every submission returns a receipt id and a one-time deletion token; `delete_my_submission` removes the record immediately.
- Read-tool queries are not retained in application analytics.
- Aggregate counts (non-identifying) may be kept after records are deleted.

## What we never collect

Prompt text, output text, transcripts, file names, project paths, hidden model context, advertising identifiers, or identity of any kind. Usage metrics are counts of exact explicit invocations of this plugin's own skills, kept against a random anonymous install id as disclosed above, and switchable off; they are never linked to a person and never cover anything outside this plugin.
