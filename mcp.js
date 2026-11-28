// Minimal MCP server (Streamable HTTP, stateless, JSON responses) — bez závislostí.
// Zpřístupní Zásilkovnu jako konektor pro Claude. API klíče zůstávají v proměnných
// Railway; do odpovědí ani logů se nikdy nedostanou.
//
// Endpoint: POST /mcp/<MCP_SECRET>   (bez nastaveného MCP_SECRET je vypnutý)
import { timingSafeEqual } from 'node:crypto';

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'varjag-zasilkovna', version: '1.1.0' };

const ACCOUNT_PROP = {
  type: 'string',
  description: 'Id účtu Zásilkovny (viz zasilkovna_accounts). Výchozí je první účet.',
};

const TOOLS = [
  {
    name: 'zasilkovna_accounts',
    description: 'Seznam nakonfigurovaných účtů Zásilkovny (id a název, např. Lovci Much, Varjag Tactical). Klíče se nevrací.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'zasilkovna_invoices',
    description: 'Seznam faktur Zásilkovny za období (CSV ze Zásilkovny, verze 2). Datum ve tvaru YYYY-MM-DD.',
    inputSchema: {
      type: 'object',
      properties: {
        account: ACCOUNT_PROP,
        from: { type: 'string', description: 'Od (YYYY-MM-DD)' },
        to: { type: 'string', description: 'Do (YYYY-MM-DD)' },
        as_file: { type: 'boolean', description: 'Vrátit originální CSV soubor ze Zásilkovny (bajt po bajtu, k uložení) místo textu' },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'zasilkovna_packets',
    description: 'Rozpis zásilek a dobírek k jedné faktuře Zásilkovny (CSV, verze 5) — totéž co rozpis_<číslo>.csv.',
    inputSchema: {
      type: 'object',
      properties: {
        account: ACCOUNT_PROP,
        number: { type: 'string', description: 'Číslo faktury Zásilkovny (= VS vyúčtování), např. 6010491574' },
        only_cod: { type: 'boolean', description: 'Jen zásilky s dobírkou' },
        as_file: { type: 'boolean', description: 'Vrátit originální CSV soubor ze Zásilkovny (bajt po bajtu, k uložení) místo textu' },
      },
      required: ['number'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'zasilkovna_packets_pohoda',
    description: 'Rozpis dobírek k faktuře ve formátu pro Pohodu (CSV) — totéž co pohoda_<číslo>.csv.',
    inputSchema: {
      type: 'object',
      properties: {
        account: ACCOUNT_PROP,
        var_symbol: { type: 'string', description: 'Variabilní symbol faktury Zásilkovny (= číslo faktury)' },
        as_file: { type: 'boolean', description: 'Vrátit originální CSV soubor ze Zásilkovny (bajt po bajtu, k uložení) místo textu' },
      },
      required: ['var_symbol'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'zasilkovna_invoice_pdf',
    description: 'PDF faktury Zásilkovny (daňový doklad) jako přiložený soubor.',
    inputSchema: {
      type: 'object',
      properties: {
        account: ACCOUNT_PROP,
        number: { type: 'string', description: 'Číslo faktury Zásilkovny' },
      },
      required: ['number'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
];

function decodeText(buf) {
  let s = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  if (/�/.test(s)) s = new TextDecoder('windows-1250').decode(buf);
  return s;
}

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const isNum = (s) => /^\d{4,15}$/.test(String(s || '').trim());

class ToolError extends Error {}

// zas = { configured(), accounts() -> [{id,label}], request(subpath, params, accountId) -> {status, contentType, buf} }
async function callTool(name, args, zas) {
  args = args || {};
  if (name === 'zasilkovna_accounts') {
    return [{ type: 'text', text: JSON.stringify({ configured: zas.configured(), accounts: zas.accounts() }) }];
  }
  if (!zas.configured()) throw new ToolError('Zásilkovna API není na serveru nakonfigurováno (chybí ZASILKOVNA_KEY / ZASILKOVNA_PASSWORD).');
  const acc = args.account != null ? String(args.account) : '';
  if (acc && !zas.accounts().some((a) => a.id === acc)) throw new ToolError('Neznámý účet "' + acc + '". Použij zasilkovna_accounts.');

  let subpath, params, kind, fileName = '';
  if (name === 'zasilkovna_invoices') {
    if (!isDate(args.from) || !isDate(args.to)) throw new ToolError('from/to musí být ve tvaru YYYY-MM-DD.');
    subpath = '/invoice.csv'; params = { from: args.from, to: args.to, version: '2', lang: 'cs' }; kind = 'csv';
    fileName = 'faktury_' + args.from + '_' + args.to + '.csv';
  } else if (name === 'zasilkovna_packets') {
    if (!isNum(args.number)) throw new ToolError('number musí být číslo faktury.');
    subpath = '/invoice-packet.csv'; params = { number: String(args.number).trim(), version: '5', lang: 'cs' };
    if (args.only_cod) params.only_cod = '1';
    kind = 'csv'; fileName = 'rozpis_' + params.number + '.csv';
  } else if (name === 'zasilkovna_packets_pohoda') {
    if (!isNum(args.var_symbol)) throw new ToolError('var_symbol musí být číslo.');
    subpath = '/invoice-packet-pohoda-payU.csv'; params = { var_symbol: String(args.var_symbol).trim(), lang: 'cs' }; kind = 'csv';
    fileName = 'pohoda_' + params.var_symbol + '.csv';
  } else if (name === 'zasilkovna_invoice_pdf') {
    if (!isNum(args.number)) throw new ToolError('number musí být číslo faktury.');
    subpath = '/invoice.pdf'; params = { number: String(args.number).trim() }; kind = 'pdf';
  } else {
    throw new ToolError('Neznámý nástroj: ' + name);
  }

  const r = await zas.request(subpath, params, acc);
  if (r.status < 200 || r.status >= 300) {
    const body = decodeText(r.buf).slice(0, 500);
    throw new ToolError('Zásilkovna vrátila stav ' + r.status + (body ? ': ' + body : ''));
  }
  if (kind === 'pdf') {
    if (!/pdf/i.test(r.contentType) && r.buf.subarray(0, 4).toString() !== '%PDF') {
      throw new ToolError('Zásilkovna nevrátila PDF: ' + decodeText(r.buf).slice(0, 300));
    }
    const number = params.number;
    return [
      { type: 'text', text: 'Faktura Zásilkovny ' + number + ' (PDF, ' + r.buf.length + ' B).' },
      { type: 'resource', resource: { uri: 'zasilkovna://invoice/' + number + '.pdf', mimeType: 'application/pdf', blob: r.buf.toString('base64') } },
    ];
  }
  if (args.as_file) {
    return [
      { type: 'text', text: 'Soubor ' + fileName + ' (originál ze Zásilkovny, ' + r.buf.length + ' B).' },
      { type: 'resource', resource: { uri: 'zasilkovna://file/' + fileName, mimeType: 'text/csv', blob: r.buf.toString('base64') } },
    ];
  }
  return [{ type: 'text', text: decodeText(r.buf) }];
}

function rpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }; }

async function handleMessage(msg, zas) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg && msg.id, -32600, 'Invalid Request');
  const isNotification = msg.id === undefined || msg.id === null;
  const { method, params } = msg;
  if (isNotification) return null;                       // notifications/initialized aj.
  switch (method) {
    case 'initialize': {
      const asked = params && params.protocolVersion;
      const protocolVersion = PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
      return rpcResult(msg.id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: 'Nástroje pro čtení faktur a rozpisů Zásilkovny (účty Lovci Much a Varjag Tactical). Pouze čtení.',
      });
    }
    case 'ping': return rpcResult(msg.id, {});
    case 'tools/list': return rpcResult(msg.id, { tools: TOOLS });
    case 'tools/call': {
      const name = params && params.name;
      if (!TOOLS.some((t) => t.name === name)) return rpcError(msg.id, -32602, 'Unknown tool: ' + name);
      try {
        const content = await callTool(name, params.arguments, zas);
        return rpcResult(msg.id, { content, isError: false });
      } catch (e) {
        const text = e instanceof ToolError ? e.message : 'Volání Zásilkovny selhalo.';
        return rpcResult(msg.id, { content: [{ type: 'text', text }], isError: true });
      }
    }
    default: return rpcError(msg.id, -32601, 'Method not found: ' + method);
  }
}

function secretOk(given, expected) {
  const a = Buffer.from(String(given || '')), b = Buffer.from(String(expected || ''));
  return b.length >= 24 && a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Vrací true, pokud požadavek obsloužil (cesta /mcp...), jinak false.
export async function handleMcp(req, res, path, zas) {
  if (path !== '/mcp' && !path.startsWith('/mcp/')) return false;
  const json = (code, obj, extra = {}) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra }); res.end(obj == null ? '' : JSON.stringify(obj)); };
  const expected = (process.env.MCP_SECRET || '').trim();
  if (!expected) { json(503, { error: 'MCP endpoint je vypnutý (nastav MCP_SECRET, aspoň 24 znaků).' }); return true; }
  const given = decodeURIComponent(path.slice('/mcp/'.length).split('/')[0] || '');
  if (!secretOk(given, expected)) { json(404, { error: 'not found' }); return true; }

  if (req.method === 'GET') { json(405, { error: 'SSE stream není podporován; použij POST.' }, { allow: 'POST, DELETE' }); return true; }
  if (req.method === 'DELETE') { json(200, {}); return true; }          // bezstavový server — není co ukončit
  if (req.method !== 'POST') { json(405, { error: 'method not allowed' }, { allow: 'POST' }); return true; }

  let payload;
  try { payload = JSON.parse(await readBody(req)); }
  catch { json(400, rpcError(null, -32700, 'Parse error')); return true; }

  if (Array.isArray(payload)) {
    const out = (await Promise.all(payload.map((m) => handleMessage(m, zas)))).filter(Boolean);
    if (!out.length) { res.writeHead(202); res.end(); return true; }
    json(200, out); return true;
  }
  const out = await handleMessage(payload, zas);
  if (!out) { res.writeHead(202); res.end(); return true; }
  json(200, out);
  return true;
}
