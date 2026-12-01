# ITB MCP server

Standalone TypeScript MCP service for ITB statement discovery and test-session management. It exposes Streamable HTTP at `/mcp`; the calling MCP client must support custom HTTP headers and send its organisation `ITB-API-KEY` on every request. Keys are forwarded per request and are not stored or logged.

## Configuration and local use

Set `ITB_REST_BASE_URL` to the fixed ITB REST root (default `http://gitb-ui:9000/itb/api/rest`), `ITB_REQUEST_TIMEOUT_MS` (default 30000), `PUBLIC_BASE_URL` (for generated PDF links), and optionally `PORT` (default 3000). Do not expose this service without TLS at the ingress.

```sh
npm install
npm run build
ITB_REST_BASE_URL=https://itb.example/itb/api/rest npm start
```

Configure the MCP client URL as `https://<host>/mcp` and add header `ITB-API-KEY: <organisation-key>` in its HTTP transport settings. The server does not implement OAuth.

## Example workflow

Call `itb_list_statements` to obtain system/actor key pairs, or call `itb_list_tests` to discover the organisation-scoped catalog of systems, specifications, actors, suites and cases. Then call `itb_start_tests` with the appropriate system, actor, suite and case identifiers and any suite-specific `inputMapping`. The catalog includes names and identifiers, but may not expose script-level input requirements. Save every returned session ID. Poll with `itb_get_test_status`; inspect `endTime` and `result` (`SUCCESS`, `FAILURE`, or `UNDEFINED`) separately. Finally call `itb_get_test_report` for XML or PDF. XML is limited to 10 MiB. PDF links expire after five minutes and downloads also require the organisation key.

`itb_list_tests` calls the ITB+ REST endpoint `GET /api/rest/catalog`. Deploy the updated ITB+ UI service before enabling this MCP tool; older ITB deployments return 404 for this endpoint.

Starting a test does not operate the wallet. A test may still need wallet automation, authentication, user consent, or other suite actions. Never blindly retry a timed-out start: ITB may have created the session. Check status first. `POST /tests/stop` stops the ITB session but may not cancel an independent protocol transaction.

## Docker

Build and run independently with `docker build -t itb-mcp ./itb-mcp`; provide the configuration variables and publish port 3000 behind a TLS ingress. The root Compose file includes an optional `itb-mcp` service on the private Compose network, configured to reach `gitb-ui:9000`.
