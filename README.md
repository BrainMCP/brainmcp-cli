# brainMCP CLI source

Readable source of the published [`@brainmcp/brainmcp`](https://www.npmjs.com/package/@brainmcp/brainmcp) CLI, version 0.1.51. The brainMCP plugins bundle this CLI to run their lifecycle hooks; this repository lets anyone review what those hooks run.

Generated from the private brainMCP monorepo at commit `ff72293cbfd03ce93ad73a4f8990a4319ec7664b` for each release. Do not edit it by hand; report issues to team@brainmcp.ai.

## Layout

- `packages/cli`: the CLI and its hook runtime (`src/runtime`), tests, and build scripts.
- `packages/agent-config/src/index.ts` and `packages/api-client/src/index.ts`: the two workspace modules the build vendors into `dist/` as `agent-config.js` and `api-client.js`.
- `packages/types/src`: the capture, consent, orient and intent contract types that agent-config re-exports (`capture-contract.ts`, `consent-binding.ts`, `intents.ts`, `orient.ts`, `rule-delivery.ts`, `rule-triggers.ts` and what they import). The build erases them; the typecheck reads them.

## Build and check

```bash
cd packages/cli
npm install
npm run build
npm run typecheck
npm run lint
npm test
```

The output in `packages/cli/dist` matches the files the npm package and the plugins ship (compiled JavaScript without source maps). A few tests compare the CLI with files elsewhere in the private monorepo (the MCP server's tool list, the API's digest limits, the generated plugin hooks); they report as skipped here.

## What the CLI connects to

See `packages/cli/README.md`. In short: `https://mcp.brainmcp.ai` (OAuth discovery), `https://dash.brainmcp.ai` (sign-in), and `https://api.brainmcp.ai` (workspace orientation and, only after you opt in, session digests). Session capture is off by default.
