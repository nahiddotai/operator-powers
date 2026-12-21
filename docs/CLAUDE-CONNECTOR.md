# Operator Powers connector for Claude

Operator Powers gives Claude 28 practical skills for running and growing a small business, client work or a creator brand. The connector serves those skills to Claude, plus the public catalogue and release notes.

## Connect

Add Operator Powers from the Claude Connectors Directory. If you're adding it by URL, use:

```text
https://operator-powers.nahiddotai.workers.dev/connector
```

You don't need an account, sign-in or API key. To run the skills, use a Claude client and model that support Skills over MCP. Then tell Claude what you want to get done and ask it to find an Operator Powers skill to help, or ask it to use Start Here.

## What the tools do

Six tools only read:

| Tool | What it does |
| --- | --- |
| Search Operator Powers | Finds skills in the public catalogue |
| Get Power Details | Shows one skill's details |
| Get Operator Powers Updates | Lists release notes |
| Get Product Status | Says whether the service is healthy |
| Preview Feedback | Builds a preview of feedback for you to check. Nothing is saved |
| Preview a Power Request | Builds a preview of a skill request for you to check. Nothing is saved |

Three tools make changes, and only on this Operator Powers server:

| Tool | What it does |
| --- | --- |
| Submit Approved Feedback | Saves your rating and note about a skill, after you approve the exact text |
| Submit an Approved Power Request | Saves your request for a missing skill, after you approve the exact text |
| Delete My Submission | Permanently deletes feedback or a request you sent, using your receipt and deletion token |

The server refuses a submission unless it carries the approval token from the preview, and the text must match what you approved. Nothing is sent to any other service. No tool can publish, pay, install anything or change access.

## Your data

Approved feedback and requests are stored on the Operator Powers server for up to 12 months unless you delete them sooner. The connector doesn't need your files, accounts or keys. Skills that make a file, like a report or an instruction file, ask you where to save it, or give you the text to paste yourself.

Full details: [Privacy](../plugins/operator-powers/docs/PRIVACY.md) · [Terms](../plugins/operator-powers/docs/TERMS.md)

## Help

Questions or problems: [open an issue](https://github.com/nahiddotai/operator-powers/issues).
