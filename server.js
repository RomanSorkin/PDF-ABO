// Zero-dependency server for the ABO/GPC toolkit.
// Serves ./public, /healthz for Railway, a stub /api/convert, and a
// server-side proxy to the Zásilkovna (Packeta) invoice API so that the
// API key/password never reach the browser. Credentials come from env vars.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, dirname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleMcp } from './mcp.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(__dirname, 'public');
const PORT = process.env.PORT || 3000;

// --- Zásilkovna / Packeta účty (nastav v Railway → Variables) ---
// Účet 1 (stávající, zpětně kompatibilní): ZASILKOVNA_KEY / ZASILKOVNA_PASSWORD / ZASILKOVNA_LABEL
// Účet 2..9: ZASILKOVNA_KEY_2 / ZASILKOVNA_PASSWORD_2 / ZASILKOVNA_LABEL_2, atd.
const ZAS_BASE = 'https://www.zasilkovna.cz/api';
function loadZasAccounts() {
  const a = [];
  const k1 = (process.env.ZASILKOVNA_KEY || '').trim();
  const p1 = (process.env.ZASILKOVNA_PASSWORD || '').trim();
  if (k1 && p1) a.push({ id: '1', label: (process.env.ZASILKOVNA_LABEL || 'Lovci Much').trim(), key: k1, pw: p1 });
  for (let i = 2; i <= 9; i++) {
    const k = (process.env['ZASILKOVNA_KEY_' + i] || '').trim();
    const p = (process.env['ZASILKOVNA_PASSWORD_' + i] || '').trim();
    if (k && p) a.push({ id: String(i), label: (process.env['ZASILKOVNA_LABEL_' + i] || ('Účet ' + i)).trim(), key: k, pw: p });
  }
  return a;
}
const ZAS_ACCOUNTS = loadZasAccounts();
const zasAccount = (id) => ZAS_ACCOUNTS.find(a => a.id === String(id)) || ZAS_ACCOUNTS[0];
// Optional access gate: if APP_TOKEN is set, /api/zasilkovna/* requires the
// matching token in the x-app-token header. If unset, the endpoints are open.
const APP_TOKEN = process.env.APP_TOKEN || '';

// --- Gmail MCP server (pro automatické stažení GoPay vyúčtování z e-mailu) ---
// GMAIL_MCP_URL = veřejná /mcp adresa tvého Gmail MCP serveru.
const GMAIL_MCP_URL = (process.env.GMAIL_MCP_URL || '').trim();
const GMAIL_MCP_ACCOUNT = (process.env.GMAIL_MCP_ACCOUNT || 'varjag.claude@gmail.com').trim();
const GMAIL_MCP_QUERY = (process.env.GMAIL_MCP_QUERY || 'GoPay vyúčtování').trim();
const gmailConfigured = () => Boolean(GMAIL_MCP_URL);

const zasConfigured = () => ZAS_ACCOUNTS.length > 0;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png',
  '.gpc': 'text/plain; charset=windows-1250',
};
const JSONT = TYPES['.json'];
const send = (res, code, type, body) => { res.writeHead(code, { 'content-type': type }); res.end(body); };

// One call to the Zásilkovna API. Key and password are injected here; the full
// URL (with secrets) is never logged or returned. Shared by the HTTP proxy and MCP.
async function zasRequest(subpath, params, accountId) {
  const acct = zasAccount(accountId);
  const target = new URL(ZAS_BASE + subpath);
  target.searchParams.set('key', acct.key);
  target.searchParams.set('password', acct.pw);
  for (const [p, v] of Object.entries(params || {})) {
    if (v != null && v !== '') target.searchParams.set(p, v);
  }
  const upstream = await fetch(target, { headers: { Accept: '*/*' } });
  const buf = Buffer.from(await upstream.arrayBuffer());
  return { status: upstream.status, contentType: upstream.headers.get('content-type') || 'text/plain; charset=utf-8', buf };
}

// Proxy a Zásilkovna endpoint. Only whitelisted params are forwarded.
async function proxyZasilkovna(subpath, allowed, url, res) {
  if (!zasConfigured())
    return send(res, 503, JSONT, JSON.stringify({ error: 'Zásilkovna API není nakonfigurováno (chybí ZASILKOVNA_KEY / ZASILKOVNA_PASSWORD).' }));
  const params = {};   // 'account' se NEposílá do Zásilkovny (není v allowed)
  for (const p of allowed) params[p] = url.searchParams.get(p);
  try {
    const r = await zasRequest(subpath, params, url.searchParams.get('account'));
    res.writeHead(r.status, { 'content-type': r.contentType, 'cache-control': 'no-store' });
    res.end(r.buf);
  } catch {
    // Deliberately do not include the target URL in the message/log.
    send(res, 502, JSONT, JSON.stringify({ error: 'Volání Zásilkovny selhalo.' }));
  }
}

// Rozhraní pro MCP konektor (mcp.js) — bez přístupu ke klíčům.
const ZAS_FOR_MCP = {
  configured: zasConfigured,
  accounts: () => ZAS_ACCOUNTS.map(a => ({ id: a.id, label: a.label })),
  request: (subpath, params, accountId) => zasRequest(subpath, params, accountId),
};

// ---- Minimal MCP (Streamable HTTP) client: initialize -> initialized -> tools/call ----
// Handles both application/json and text/event-stream responses. No dependencies.
function mcpHeaders(sid) {
  const h = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (sid) h['Mcp-Session-Id'] = sid;
  return h;
}
async function mcpRead(resp) {
  const ct = resp.headers.get('content-type') || '';
  const text = await resp.text();
  if (ct.includes('text/event-stream')) {
    const msgs = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('data:')) { try { msgs.push(JSON.parse(line.slice(5).trim())); } catch {} }
    }
    return msgs;
  }
  try { return [JSON.parse(text)]; } catch { return []; }
}
async function mcpInit(url) {
  const body = { jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'abo-gpc-viewer', version: '1.0' } } };
  const r = await fetch(url, { method: 'POST', headers: mcpHeaders(''), body: JSON.stringify(body) });
  if (!r.ok && r.status !== 200) throw new Error('MCP initialize HTTP ' + r.status);
  const sid = r.headers.get('mcp-session-id') || r.headers.get('Mcp-Session-Id') || '';
  await mcpRead(r);
  // notifications/initialized (fire and forget)
  try { await fetch(url, { method: 'POST', headers: mcpHeaders(sid), body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) }); } catch {}
  return sid;
}
async function mcpTool(url, sid, name, args, id) {
  const r = await fetch(url, { method: 'POST', headers: mcpHeaders(sid),
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) });
  const msgs = await mcpRead(r);
  const resp = msgs.find(m => m && m.id === id) || msgs[msgs.length - 1];
  if (!resp) throw new Error('MCP: prázdná odpověď od nástroje ' + name);
  if (resp.error) throw new Error('MCP ' + name + ': ' + (resp.error.message || 'chyba'));
  const content = (resp.result && resp.result.content) || [];
  const textPart = content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  return textPart;
}
const jparse = (s) => { try { return JSON.parse(s); } catch { return null; } };

// Pull GoPay clearing XML attachments from the mailbox via the Gmail MCP server.
async function fetchGopayClearings() {
  const url = GMAIL_MCP_URL, account = GMAIL_MCP_ACCOUNT;
  const sid = await mcpInit(url);
  const listTxt = await mcpTool(url, sid, 'list_emails', { account, query: GMAIL_MCP_QUERY, max_results: 50 }, 2);
  const listData = jparse(listTxt);
  const emails = (Array.isArray(listData) ? listData : [listData]).flatMap(x => (x && x.emails) || []);
  const out = [];
  let id = 10;
  for (const em of emails) {
    const attTxt = await mcpTool(url, sid, 'list_attachments', { account, message_id: em.id }, id++);
    const attData = jparse(attTxt) || {};
    const xmls = (attData.attachments || []).filter(a => /\.xml$/i.test(a.filename || '') || /xml/i.test(a.mimeType || ''));
    for (const a of xmls) {
      const gotTxt = await mcpTool(url, sid, 'get_attachment', { account, message_id: em.id, attachment_id: a.attachmentId }, id++);
      const got = jparse(gotTxt);
      if (got && got.data) out.push({ filename: a.filename, xml: Buffer.from(got.data, 'base64').toString('utf8') });
    }
  }
  return out;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;

  if (path === '/healthz') return send(res, 200, JSONT, '{"ok":true}');

  // MCP konektor pro Claude: POST /mcp/<MCP_SECRET>
  if (await handleMcp(req, res, path, ZAS_FOR_MCP)) return;

  // ARES: obohacení dodavatele podle IČO (veřejný registr MFČR, bez klíče). Server proxy — ARES nemá CORS.
  if (path.startsWith('/api/ares/')) {
    const ico = (path.split('/').pop() || '').replace(/\D/g, '');
    if (!/^\d{8}$/.test(ico)) return send(res, 400, JSONT, JSON.stringify({ error: 'IČO musí být 8 číslic.' }));
    try {
      const r = await fetch('https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/' + ico, { headers: { Accept: 'application/json' } });
      if (r.status === 404) return send(res, 200, JSONT, JSON.stringify({ found: false, ico }));
      if (!r.ok) return send(res, 502, JSONT, JSON.stringify({ error: 'ARES vrátil stav ' + r.status }));
      const d = await r.json();
      const s = d.sidlo || {};
      const cislo = s.cisloDomovni ? (s.cisloDomovni + (s.cisloOrientacni ? '/' + s.cisloOrientacni : '')) : '';
      const out = {
        found: true,
        ico: d.ico || ico,
        name: d.obchodniJmeno || '',
        dic: d.dic || '',
        street: [s.nazevUlice, cislo].filter(Boolean).join(' ') || '',
        city: s.nazevObce || s.nazevMestskeCastiObvodu || '',
        zip: (s.psc != null ? String(s.psc) : '').replace(/(\d{3})(\d{2})/, '$1 $2'),
        country: (s.kodStatu && s.kodStatu !== 'CZ') ? s.kodStatu : 'CZ',
        textAddress: s.textovaAdresa || ''
      };
      return send(res, 200, JSONT, JSON.stringify(out));
    } catch (e) {
      return send(res, 502, JSONT, JSON.stringify({ error: 'ARES nedostupný: ' + (e.message || e) }));
    }
  }

  // GoPay: stav (je nakonfigurovaný MCP most na e-mail?)
  if (path === '/api/gopay/status')
    return send(res, 200, JSONT, JSON.stringify({ configured: gmailConfigured(), tokenRequired: Boolean(APP_TOKEN), account: GMAIL_MCP_ACCOUNT }));

  // GoPay: stáhni clearing XML z e-mailu přes MCP server
  if (path === '/api/gopay/clearings') {
    if (APP_TOKEN && req.headers['x-app-token'] !== APP_TOKEN)
      return send(res, 401, JSONT, JSON.stringify({ error: 'Neplatný nebo chybějící přístupový token.' }));
    if (!gmailConfigured())
      return send(res, 503, JSONT, JSON.stringify({ error: 'Není nastaveno GMAIL_MCP_URL (adresa tvého Gmail MCP serveru).' }));
    try {
      const clearings = await fetchGopayClearings();
      return send(res, 200, JSONT, JSON.stringify({ count: clearings.length, clearings }));
    } catch (e) {
      return send(res, 502, JSONT, JSON.stringify({ error: 'Stažení z e-mailu selhalo: ' + (e.message || e) }));
    }
  }

  // Non-sensitive: lets the UI know whether the backend is ready and gated.
  // Adds structural diagnostics (lengths/shape, never the values) to help spot
  // a swapped key/password or stray whitespace. Gated by token when APP_TOKEN is set.
  if (path === '/api/zasilkovna/status') {
    const authed = !APP_TOKEN || req.headers['x-app-token'] === APP_TOKEN;
    const accounts = ZAS_ACCOUNTS.map(a => {
      const o = { id: a.id, label: a.label };
      if (authed) {
        o.keyLength = a.key.length;
        o.passwordLength = a.pw.length;
        o.passwordLooksHex = /^[0-9a-f]+$/i.test(a.pw);
        o.keyEqualsPassword = a.key === a.pw;
      }
      return o;
    });
    return send(res, 200, JSONT, JSON.stringify({ configured: zasConfigured(), tokenRequired: Boolean(APP_TOKEN), accounts }));
  }

  // Zásilkovna proxy routes
  if (path.startsWith('/api/zasilkovna/')) {
    if (APP_TOKEN && req.headers['x-app-token'] !== APP_TOKEN)
      return send(res, 401, JSONT, JSON.stringify({ error: 'Neplatný nebo chybějící přístupový token.' }));
    if (path === '/api/zasilkovna/invoices')       // list of invoices (CSV)
      return proxyZasilkovna('/invoice.csv', ['from', 'to', 'version', 'lang'], url, res);
    if (path === '/api/zasilkovna/packet')          // per-packet breakdown (CSV)
      return proxyZasilkovna('/invoice-packet.csv', ['number', 'var_symbol', 'version', 'lang', 'only_cod', 'cod_date'], url, res);
    if (path === '/api/zasilkovna/packet-pohoda')   // per-packet breakdown, Pohoda format
      return proxyZasilkovna('/invoice-packet-pohoda-payU.csv', ['number', 'var_symbol', 'lang'], url, res);
    if (path === '/api/zasilkovna/pdf')             // single invoice as PDF
      return proxyZasilkovna('/invoice.pdf', ['number', 'var_symbol'], url, res);
    return send(res, 404, JSONT, '{"error":"unknown endpoint"}');
  }

  if (path === '/api/convert') {
    if (req.method !== 'POST') return send(res, 405, JSONT, '{"error":"method not allowed"}');
    return send(res, 501, JSONT, '{"error":"PDF -> GPC conversion not implemented yet"}');
  }

  // Static files (with path-traversal guard)
  const rel = normalize(path === '/' ? '/index.html' : path);
  const filePath = join(PUBLIC, rel);
  if (!filePath.startsWith(PUBLIC)) return send(res, 403, 'text/plain', 'Forbidden');
  try {
    const data = await readFile(filePath);
    send(res, 200, TYPES[extname(filePath)] || 'application/octet-stream', data);
  } catch {
    try {
      const shell = await readFile(join(PUBLIC, 'index.html'));
      send(res, 200, TYPES['.html'], shell);
    } catch {
      send(res, 404, 'text/plain', 'Not found');
    }
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`ABO/GPC toolkit running on http://0.0.0.0:${PORT}  (Zásilkovna: ${zasConfigured() ? 'configured' : 'not configured'})`);
});
