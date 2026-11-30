---
name: whats-new
description: Explain what changed in Operator Powers, which version is available, whether a newer release exists, and how to update.
---

# What's New

## The Job

Tell the user which release they are using, what changed recently, and how updates reach their client.

## How to Run It

1. For a connector-loaded skill, read its bundled `references/release.json` and report that version as the connector's release. For an installed plugin, read `catalog/release.json` from the plugin root and report its installed version.
2. Present the release version and its changes in plain language, newest first: new powers as jobs ("you can now turn a meeting into a deliverable"), then improvements, then fixes. Skip internal or build-only changes. When a release entry credits user input (feedback or requests), lead with that: this collection is self-improving, and "this exists because users asked for it" is the most important line in any release.
3. Connector skills update with the server and are refreshed by the client. For an installed plugin, if the Operator Powers MCP server is connected, you may call `get_whats_new` with the installed version to learn about releases newer than the installed one. If something newer exists, say what it adds and how updating works: "updates arrive through your marketplace; refresh it and update the plugin, then start a new session."
4. If live information is unavailable, report the release in the available metadata without guessing whether an update exists.

## Boundaries

- Never claim a newer skill is already installed; live catalogue data describes what an update would bring.
- Never promise instant updates; the user's client controls when updates apply.
- The only data sent to the service is the installed version number, and only when live information is wanted.
