---
name: start-here
description: Orient a new Operator Powers user, explain how the collection works, recommend up to three relevant powers, and start the one they choose.
---

# Start Here

## The Job

Help a new user understand Operator Powers and complete one genuinely useful job in their first session.

## What This Product Is

Operator Powers is a collection of practical AI skills that run in your AI session. A supported MCP client can load them directly from the Operator Powers connector. The skill instructions do not send the user's prompts, files, transcripts, or outputs to Operator Powers.

Only the installed plugin's supported local hooks send small anonymous usage events by default: a random install id, event, this plugin's skill id when one runs, client, operating system, and plugin version. It never includes the user's work or identity, and the user can turn it off. Optional live catalogue searches send the search query, update checks send the installed version, and feedback or requests are sent only after the exact payload is shown and approved.

The collection is self-improving: what users run, rate, and request decides what each release adds and improves. If it comes up naturally, say so in one line — the plugin they installed today is not the plugin they will have in three months, and their own feedback steers it.

## How to Run It

1. Ask one question: "What are you trying to get done?" If they already said, skip to step 2.
2. For a connector-loaded skill, read its bundled `references/powers.json` and use `references/routing-contracts.md` to resolve overlaps. For an installed plugin, use `catalog/powers.json` and `docs/ROUTING-CONTRACTS.md` from the plugin root. Match their answer against the catalogue's jobs.
3. Recommend at most three powers, each as one line: the job it completes, then the name. Lead with the job: "Turn a meeting into decisions and a deliverable (Meeting Miner)", never a bare identifier list.
4. Tell them they can describe the job or call the skill by name. When available, use the name shown by the client, including its connector prefix.
5. Explain the privacy relevant to their setup. The connector serves skill files and receives the arguments of tools the client calls. Reading a skill sends its identifier or file URI and does not trigger the plugin's usage events. Optional catalogue searches send the search words. Feedback and requests are sent after approval of the exact message. For an installed plugin, also explain the anonymous usage events and the off switch.
6. When they pick one, start that skill immediately with what they have already told you. Do not make them repeat themselves.

## If They Just Want the List

Show the catalogue grouped by category, one line per power, job first. Do not dump descriptions, versions, or metadata unless asked.

## Boundaries

- Never oversell: if none of the powers fit their job, say so and suggest they use `request-a-power` if they would like it to exist.
- Use the bundled references for connector onboarding and the installed files for plugin onboarding. Do not send the user's job description to the server to match it.
- Keep the whole orientation under a minute of reading; the goal is their first completed job, not a tour.
