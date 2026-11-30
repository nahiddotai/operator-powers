# Operator Powers MCP Worker

The production service is a single Cloudflare Worker backed by D1 and KV.

## Production endpoints

- `/mcp` serves Skills over MCP, existing tools, and catalogue resources over stateless Streamable HTTP.
- `/health` — public service and release health
- `/t` — anonymous, fixed-shape activation telemetry
- `/dashboard` — owner metrics dashboard
- `/stats` — owner metrics JSON protected by `STATS_KEY`

## Build and run the local checks

```sh
cd mcp-service
npm ci
npm run typecheck
npm test
```

The build takes the skills from `plugins/operator-powers/skills/` and gives the connector versions their catalogue and release references. Wrangler packages this snapshot into the Worker. The tests use fresh local D1 and KV bindings with synthetic data, then remove the temporary Worker bundle. They exercise skill discovery and file integrity, legacy clients, and the tool and HTTP routes.

Skills are served through `io.modelcontextprotocol/skills`. Use the current `/mcp` endpoint for both connector and native plugin clients once the candidate has been deployed. A Claude custom-connector test is a separate release check.

## Required Cloudflare secrets

Set these once in the production Worker:

```sh
npx wrangler secret put TOKEN_SECRET
npx wrangler secret put STATS_KEY
```

`OPENAI_APPS_CHALLENGE` is optional after domain verification is complete.

## Automatic deployment

Pull requests validate the plugin and generated catalogue, type-check, dry-run the Worker build, and test it with local bindings. Pushes to `main` run those checks, then deploy through Wrangler and verify `/health`.

Add these GitHub Actions repository secrets:

- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN`

Create the API token with the narrow Cloudflare **Edit Cloudflare Workers**
template and restrict it to the account that owns `operator-powers`. The token
also needs access to the bound D1 database because CI applies `schema.sql`.

## Manual deployment

```sh
cd mcp-service
npm ci
npm run deploy:production
```

Do not commit Cloudflare tokens, `STATS_KEY`, `TOKEN_SECRET`, `.dev.vars`, or
`.stats-key`.
