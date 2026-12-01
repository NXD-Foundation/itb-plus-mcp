import express from 'express';
import { randomBytes } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const base = (process.env.ITB_REST_BASE_URL ?? 'http://gitb-ui:9000/itb/api/rest').replace(/\/$/, '');
const timeout = Number(process.env.ITB_REQUEST_TIMEOUT_MS ?? 30000);
const maxBytes = 10 * 1024 * 1024;
const links = new Map<string, { session: string; expiry: number }>();
class ApiError extends Error { constructor(readonly status: number, message: string, readonly retry?: string) { super(message); } }

async function request<T>(key: string, path: string, method = 'GET', body?: unknown): Promise<T> {
  let response: Response;
  try { response = await fetch(`${base}${path}`, { method, headers: { 'ITB-API-KEY': key, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout) }); }
  catch { throw new Error('ITB timed out or is unreachable. A start may already have created sessions; check status before retrying.'); }
  if (!response.ok) {
    const status = response.status;
    throw new ApiError(status, status === 401 || status === 403 ? 'ITB rejected the organisation key or REST access.' : status === 429 ? 'ITB rate limit reached; wait before retrying.' : `ITB rejected the request (HTTP ${status}); check identifiers and inputs.`, response.headers.get('retry-after') ?? undefined);
  }
  return response.json() as Promise<T>;
}
function makeServer(key: string) {
  const server = new McpServer({ name: 'itb-mcp', version: '1.0.0' });
  const wrap = async (fn: () => Promise<unknown>) => { try { return { content: [{ type: 'text' as const, text: JSON.stringify(await fn()) }] }; } catch (e) { const err = e as Error; const hint = e instanceof ApiError && e.retry ? `${err.message} Retry-After: ${e.retry}.` : err.message; return { isError: true, content: [{ type: 'text' as const, text: hint }] }; } };
  server.tool('itb_list_statements', 'List the system and actor key pairs accessible to this organisation. ITB REST does not expose suite/case discovery.', {}, () => wrap(() => request(key, '/conformance')));
  server.tool('itb_list_tests', 'List deployed systems, specifications, actors, suites and cases accessible to this organisation. Use returned system and actor keys to start tests; case metadata may omit inputs declared only in test scripts.', { systemKey: z.string().optional(), actorKey: z.string().optional(), suiteKey: z.string().optional() }, args => wrap(async () => {
    const catalog = await request<{ organisation?: string; systems: Array<{id:number;name:string;key:string}>; specifications: Array<{id:number;name:string;actors:Array<{id:number;name:string;key:string}>;testSuites:Array<{id:number;name:string;key:string;testCases:Array<{id:number;name:string;key:string}>}>}> }>(key, '/catalog');
    return { ...catalog, systems: args.systemKey ? catalog.systems.filter(x => x.key === args.systemKey) : catalog.systems, specifications: catalog.specifications.map(spec => ({ ...spec, actors: args.actorKey ? spec.actors.filter(x => x.key === args.actorKey) : spec.actors, testSuites: spec.testSuites.filter(suite => (!args.suiteKey || suite.key === args.suiteKey) && (!args.actorKey || spec.actors.some(actor => actor.key === args.actorKey)) ) })).filter(spec => spec.testSuites.length > 0) };
  }));
  const input = z.object({ name: z.string().optional(), embeddingMethod: z.enum(['STRING','BASE64','URI']).optional(), value: z.string().optional(), type: z.enum(['string','number','boolean','binary','object','schema','map','list']).optional(), encoding: z.string().optional(), item: z.array(z.any()).optional() }).strict();
  server.tool('itb_start_tests', 'Start sessions asynchronously by default. Wallet actions, authentication, consent, and suite inputs may still be required. Do not retry a timed-out start before checking status.', { system: z.string().optional(), actor: z.string().optional(), testSuite: z.array(z.string()).optional(), testCase: z.array(z.string()).optional(), forceSequentialExecution: z.boolean().optional(), waitForCompletion: z.boolean().optional(), maximumWaitTime: z.number().int().min(1).max(60000).optional(), executionDelay: z.number().optional(), inputMapping: z.array(z.object({ testSuite: z.array(z.string()).optional(), testCase: z.array(z.string()).optional(), input }).strict()).optional() }, args => wrap(() => request(key, '/tests/start', 'POST', args)));
  server.tool('itb_get_test_status', 'Check session completion and result; HTTP request success does not mean the test passed.', { session: z.array(z.string()).min(1), withLogs: z.boolean().optional(), withReports: z.boolean().optional() }, args => wrap(() => request(key, '/tests/status', 'POST', args)));
  server.tool('itb_stop_tests', 'Stop specified ITB test sessions.', { session: z.array(z.string()).min(1) }, args => wrap(async () => { await request(key, '/tests/stop', 'POST', args); return { stopped: args.session }; }));
  server.tool('itb_get_test_report', 'Return a bounded XML report or an authenticated PDF link valid for five minutes.', { sessionId: z.string().min(1), format: z.enum(['xml','pdf']).default('xml') }, args => wrap(async () => {
    if (args.format === 'pdf') {
      for (const [token, value] of links) if (value.expiry < Date.now()) links.delete(token);
      if (links.size >= 10000) throw new Error('PDF link capacity reached. Retry shortly.');
      const token = randomBytes(32).toString('base64url'); links.set(token, { session: args.sessionId, expiry: Date.now() + 300000 });
      return { url: `${process.env.PUBLIC_BASE_URL ?? ''}/reports/${token}`, expiresInSeconds: 300, requiresITBApiKey: true };
    }
    const response = await fetch(`${base}/tests/report/${encodeURIComponent(args.sessionId)}`, { headers: { 'ITB-API-KEY': key, Accept: 'application/xml' }, signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw new ApiError(response.status, `ITB report request failed (HTTP ${response.status}).`);
    const bytes = new Uint8Array(await response.arrayBuffer()); if (bytes.byteLength > maxBytes) throw new Error('XML report exceeds the 10 MiB limit.');
    return { sessionId: args.sessionId, format: 'xml', report: new TextDecoder().decode(bytes) };
  }));
  return server;
}
const app = express(); app.use(express.json({ limit: '1mb' })); app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.all('/mcp', async (req, res) => {
  const key = req.header('ITB-API-KEY')?.trim(); if (!key) { res.status(401).json({ error: 'ITB-API-KEY header is required.' }); return; }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined }); const server = makeServer(key);
  res.on('close', () => { void transport.close(); void server.close(); });
  try { await server.connect(transport); await transport.handleRequest(req, res, req.body); } catch { if (!res.headersSent) res.status(500).json({ error: 'MCP request failed.' }); }
});
app.get('/reports/:token', async (req, res) => {
  const key = req.header('ITB-API-KEY')?.trim(); if (!key) { res.status(401).send('ITB-API-KEY header is required.'); return; }
  const item = links.get(req.params.token); if (!item || item.expiry < Date.now()) { links.delete(req.params.token); res.status(404).send('Report link expired or not found.'); return; }
  try { const upstream = await fetch(`${base}/tests/report/${encodeURIComponent(item.session)}`, { headers: { 'ITB-API-KEY': key, Accept: 'application/pdf' }, signal: AbortSignal.timeout(timeout) }); if (!upstream.ok) { res.status(upstream.status).send('ITB report request failed.'); return; } const bytes = Buffer.from(await upstream.arrayBuffer()); if (bytes.length > maxBytes) { res.status(413).send('PDF exceeds 10 MiB.'); return; } res.type('application/pdf').send(bytes); }
  catch { res.status(502).send('Could not retrieve report from ITB.'); }
});
app.listen(Number(process.env.PORT ?? 3000), '0.0.0.0', () => console.log(`ITB MCP listening on ${process.env.PORT ?? 3000}`));
