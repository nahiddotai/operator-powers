# Use Operator Powers in Claude

## Connect by URL

Once the 1.1.0 Worker is deployed, add Operator Powers as a [custom remote connector](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp):

```text
https://operator-powers.nahiddotai.workers.dev/mcp
```

On a Claude plan and client that support [Skills over MCP](https://claude.com/resources/articles/skills-over-mcp-tasks-and-more), connect and ask Claude to use Start Here from Operator Powers. For a quick test, ask it to turn meeting notes you supply into decisions and next actions using Meeting Miner. Claude Code shows connector skills under the server's prefix. Team availability depends on your organization's settings.

## Install the Claude Code plugin

1. Add the marketplace:
   `/plugin marketplace add nahiddotai/operator-powers`
2. Install:
   `/plugin install operator-powers@nahiddotai`
3. Review what the installer shows you: the plugin ships skills, three hooks (session notice, discovery hints, submission guard), and one update server (MCP) server. All hook source is in `hook-runner/` in this repository.
4. Start a new session. You'll see a one-time welcome line. Say the job you want done, or run `/operator-powers:start-here`.

Requirements: the hooks need Node.js on your machine. Without Node, every skill still works; you just lose the welcome notice, hints, and the local submission guard.

Updating: `/plugin marketplace update nahiddotai` then update the plugin when a new version shows. Changes apply in a new session. Run `whats-new` after updating.

Disabling hooks: manage or disable this plugin's hooks anytime via `/hooks` or by disabling the plugin; skills keep working with hooks off.
