const fs = require('fs');
const path = require('path');
const http = require('http');

// Load .env without external dependencies
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx > 0) {
      const key = trimmed.slice(0, idx).trim();
      const val = trimmed.slice(idx + 1).trim();
      if (!process.env[key]) process.env[key] = val;
    }
  }
}

const { db, initDb, resetDemoData, seedDefaultAgentsForBusiness, logAudit, nowIso } = require('./src/db');
const tools = require('./src/tools');
const orchestrator = require('./src/orchestrator');

initDb();

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function parseCookies(req) {
  const list = {};
  const rc = req.headers.cookie;
  if (!rc) return list;
  rc.split(';').forEach((cookie) => {
    const parts = cookie.split('=');
    const key = parts.shift().trim();
    const val = decodeURIComponent(parts.join('='));
    list[key] = val;
  });
  return list;
}

function buildIntegrationCookieMap(req) {
  const cookies = parseCookies(req);
  if (!cookies.nucleus_intg) return {};
  try {
    return JSON.parse(Buffer.from(cookies.nucleus_intg, 'base64url').toString('utf8')) || {};
  } catch {
    return {};
  }
}

function hydrateIntegrationsFromCookie(req) {
  const map = buildIntegrationCookieMap(req);
  const now = nowIso();
  for (const [bizId, providers] of Object.entries(map)) {
    const bizExists = db.prepare('SELECT id FROM businesses WHERE id = ?').get(bizId);
    if (!bizExists) continue;
    for (const [provider, data] of Object.entries(providers || {})) {
      if (!data || data.mode !== 'live') continue;
      db.prepare("UPDATE integrations SET mode = 'live', config_json = ?, updated_at = ? WHERE business_id = ? AND provider = ?").run(
        JSON.stringify(data.config || {}),
        now,
        bizId,
        provider
      );
    }
  }
}

function makeIntegrationCookieHeader(req, businessId, provider, mode, config) {
  const map = buildIntegrationCookieMap(req);
  if (!map[businessId]) map[businessId] = {};
  if (mode === 'live') {
    map[businessId][provider] = { mode: 'live', config };
  } else {
    delete map[businessId][provider];
  }
  const encoded = Buffer.from(JSON.stringify(map)).toString('base64url');
  const isHttps = (req.headers['x-forwarded-proto'] || '').includes('https');
  return `nucleus_intg=${encoded}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${isHttps ? '; Secure' : ''}`;
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function getScopedState(businessId) {
  const business = tools.assertBusiness(businessId);
  const businesses = db.prepare('SELECT id, name, industry FROM businesses ORDER BY id ASC').all();
  const tasks = db.prepare('SELECT * FROM tasks WHERE business_id = ? ORDER BY id DESC').all(businessId);
  const approvals = db
    .prepare("SELECT * FROM approvals WHERE business_id = ? AND status = 'pending' ORDER BY id DESC")
    .all(businessId);
  const chat = db.prepare('SELECT * FROM chat_messages WHERE business_id = ? ORDER BY id ASC').all(businessId);
  const auditLogs = db.prepare('SELECT * FROM audit_logs WHERE business_id = ? ORDER BY id DESC LIMIT 50').all(businessId);
  let pipelines = tools.ghlGetPipelines(businessId);
  try {
    pipelines = await tools.ghlGetPipelinesLive(businessId);
  } catch {}
  const contacts = tools.ghlGetContacts(businessId);
  let emails = db.prepare('SELECT * FROM emails WHERE business_id = ? ORDER BY id DESC').all(businessId);
  try {
    const liveEmails = await tools.emailListLive(businessId);
    if (liveEmails) emails = liveEmails;
  } catch {}
  let meetings = db.prepare('SELECT * FROM meetings WHERE business_id = ? ORDER BY id DESC').all(businessId);
  try {
    const liveMeetings = await tools.calendarListLive(businessId);
    if (liveMeetings) meetings = liveMeetings;
  } catch {}
  const integrations = db.prepare('SELECT * FROM integrations WHERE business_id = ? ORDER BY id ASC').all(businessId);
  const agents = db.prepare('SELECT * FROM agents WHERE business_id = ? ORDER BY is_core DESC, id ASC').all(businessId);
  const report = orchestrator.getChiefOfStaffReport(businessId);

  const companyMap = businesses.map((b) => {
    const r = orchestrator.getChiefOfStaffReport(b.id);
    const pCount = db.prepare('SELECT COUNT(*) as c FROM ghl_pipelines WHERE business_id = ?').get(b.id).c;
    const cCount = db.prepare('SELECT COUNT(*) as c FROM ghl_contacts WHERE business_id = ?').get(b.id).c;
    const ints = db.prepare('SELECT provider, mode, config_json FROM integrations WHERE business_id = ?').all(b.id);
    const ghlInt = ints.find((i) => i.provider === 'ghl');
    const emailInt = ints.find((i) => i.provider === 'email');
    const liveGhl = ghlInt?.mode === 'live';
    const liveEmail = emailInt?.mode === 'live';
    let emailAddr = null;
    try { emailAddr = JSON.parse(emailInt?.config_json || '{}').address || null; } catch {}
    return {
      ...b,
      scorePercent: r.scorePercent,
      verified: r.verified,
      waitingApproval: r.waitingApproval,
      pipelinesCount: pCount,
      contactsCount: cCount,
      liveGhl,
      liveEmail,
      liveEmailAddr: liveEmail ? emailAddr : null,
      liveCount: (liveGhl ? 1 : 0) + (liveEmail ? 1 : 0)
    };
  });

  return {
    business,
    businesses,
    companyMap,
    tasks,
    approvals,
    chat,
    auditLogs,
    report,
    ghl: { pipelines, contacts },
    emails,
    meetings,
    agents,
    integrations: integrations.map((i) => ({ ...i, config: JSON.parse(i.config_json || '{}') })),
    config: {
      groqModel: process.env.GROQ_MODEL || 'llama-3.3-70b-versatile'
    }
  };
}

const handleRequest = async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
    });
    return res.end();
  }

  const reqUrl = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = reqUrl.pathname;

  try {
    hydrateIntegrationsFromCookie(req);
    // ---------- 1-CLICK OAUTH2 (GOOGLE GMAIL/CALENDAR & GOHIGHLEVEL) ----------
    if (req.method === 'GET' && pathname === '/api/oauth/google/start') {
      const businessId = reqUrl.searchParams.get('businessId') || 'company_a';
      const clientId = process.env.GOOGLE_CLIENT_ID;
      const proto = req.headers['x-forwarded-proto'] || 'http';
      const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || req.headers.host || `localhost:${PORT}`;
      const redirectUri = process.env.GOOGLE_REDIRECT_URI || `${proto}://${host}/api/oauth/google/callback`;
      if (!clientId) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(`<h3>Google OAuth not configured yet</h3><p>Add <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> to your environment variables, with redirect URI: <code>${redirectUri}</code></p><p><a href="/">← Back to Nucleus</a></p>`);
      }
      const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('access_type', 'offline');
      authUrl.searchParams.set('prompt', 'consent');
      authUrl.searchParams.set('scope', 'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/userinfo.email');
      authUrl.searchParams.set('state', businessId);
      res.writeHead(302, { Location: authUrl.toString() });
      return res.end();
    }

    if (req.method === 'GET' && pathname === '/api/oauth/google/callback') {
      const code = reqUrl.searchParams.get('code');
      const businessId = reqUrl.searchParams.get('state') || 'company_a';
      const proto = req.headers['x-forwarded-proto'] || 'http';
      const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || req.headers.host || `localhost:${PORT}`;
      const redirectUri = process.env.GOOGLE_REDIRECT_URI || `${proto}://${host}/api/oauth/google/callback`;

      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: process.env.GOOGLE_CLIENT_ID,
          client_secret: process.env.GOOGLE_CLIENT_SECRET,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code'
        })
      });
      const tokens = await tokenRes.json();
      if (!tokenRes.ok) throw new Error(tokens.error_description || 'Google OAuth token exchange failed');

      let emailAddr = 'connected@gmail.com';
      try {
        const uRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
          headers: { Authorization: `Bearer ${tokens.access_token}` }
        });
        const uData = await uRes.json();
        if (uData.email) emailAddr = uData.email;
      } catch {}

      const cfgObj = {
        address: emailAddr,
        oauthAccessToken: tokens.access_token,
        oauthRefreshToken: tokens.refresh_token || null,
        authType: 'oauth2'
      };
      const cfg = JSON.stringify(cfgObj);
      db.prepare("UPDATE integrations SET mode = 'live', config_json = ?, updated_at = ? WHERE business_id = ? AND provider IN ('email', 'calendar')").run(
        cfg,
        nowIso(),
        businessId
      );
      logAudit(businessId, 'owner', 'oauth_google_connect', 'success', `Connected Google (${emailAddr}) via 1-click OAuth`);
      const cookieVal = makeIntegrationCookieHeader(req, businessId, 'email', 'live', cfgObj);
      res.writeHead(302, { Location: `/?connected=google&businessId=${encodeURIComponent(businessId)}`, 'Set-Cookie': cookieVal });
      return res.end();
    }

    if (req.method === 'GET' && (pathname === '/api/oauth/crm/start' || pathname === '/api/oauth/ghl/start')) {
      const businessId = reqUrl.searchParams.get('businessId') || 'company_a';
      const clientId = process.env.GHL_CLIENT_ID;
      const proto = req.headers['x-forwarded-proto'] || 'http';
      const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || req.headers.host || `localhost:${PORT}`;
      const redirectUri = process.env.GHL_REDIRECT_URI || `${proto}://${host}/api/oauth/crm/callback`;
      if (!clientId) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(`<h3>CRM OAuth not configured yet</h3><p>Add <code>GHL_CLIENT_ID</code> and <code>GHL_CLIENT_SECRET</code> to your environment variables, with redirect URI: <code>${redirectUri}</code></p><p><a href="/">← Back to Nucleus</a></p>`);
      }
      const authUrl = new URL('https://marketplace.gohighlevel.com/oauth/chooselocation');
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('scope', 'contacts.readonly contacts.write opportunities.readonly opportunities.write calendars.readonly calendars.write pipelines.create');
      authUrl.searchParams.set('state', businessId);
      res.writeHead(302, { Location: authUrl.toString() });
      return res.end();
    }

    if (req.method === 'GET' && (pathname === '/api/oauth/crm/callback' || pathname === '/api/oauth/ghl/callback')) {
      const code = reqUrl.searchParams.get('code');
      const businessId = reqUrl.searchParams.get('state') || 'company_a';
      const tokenRes = await fetch('https://services.leadconnectorhq.com/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: process.env.GHL_CLIENT_ID,
          client_secret: process.env.GHL_CLIENT_SECRET,
          grant_type: 'authorization_code',
          code
        })
      });
      const tokens = await tokenRes.json();
      if (!tokenRes.ok) throw new Error(tokens.error_description || 'GHL OAuth token exchange failed');

      const cfgObj = {
        locationId: tokens.locationId,
        apiKey: tokens.access_token,
        refreshToken: tokens.refresh_token || null,
        authType: 'oauth2'
      };
      const cfg = JSON.stringify(cfgObj);
      db.prepare("UPDATE integrations SET mode = 'live', config_json = ?, updated_at = ? WHERE business_id = ? AND provider = 'ghl'").run(
        cfg,
        nowIso(),
        businessId
      );
      logAudit(businessId, 'owner', 'oauth_ghl_connect', 'success', `Connected GHL Location ${tokens.locationId} via 1-click OAuth`);
      const cookieVal = makeIntegrationCookieHeader(req, businessId, 'ghl', 'live', cfgObj);
      res.writeHead(302, { Location: `/?connected=ghl&businessId=${encodeURIComponent(businessId)}`, 'Set-Cookie': cookieVal });
      return res.end();
    }

    // ---------- API ROUTES ----------
    if (req.method === 'GET' && pathname === '/api/state') {
      const businessId = reqUrl.searchParams.get('businessId') || 'company_a';
      return sendJson(res, 200, await getScopedState(businessId));
    }

    if (req.method === 'POST' && pathname === '/api/voyage') {
      const body = await readBody(req);
      const businessId = body.businessId || 'company_a';
      const result = await orchestrator.submitRequest({
        businessId,
        source: 'voyage',
        text: body.task || '',
        details: body.details || ''
      });
      return sendJson(res, 200, { result, state: await getScopedState(businessId) });
    }

    if (req.method === 'POST' && pathname === '/api/chat') {
      const body = await readBody(req);
      const businessId = body.businessId || 'company_a';
      const result = await orchestrator.submitRequest({
        businessId,
        source: 'owner',
        text: body.message || ''
      });
      return sendJson(res, 200, { result, state: await getScopedState(businessId) });
    }

    const approveMatch = pathname.match(/^\/api\/approvals\/(\d+)\/decide$/);
    if (req.method === 'POST' && approveMatch) {
      const approvalId = Number(approveMatch[1]);
      const body = await readBody(req);
      const businessId = body.businessId || 'company_a';
      const result = await orchestrator.decideApproval(businessId, approvalId, body.decision, body.edits || null);
      return sendJson(res, 200, { result, state: await getScopedState(businessId) });
    }

    if (req.method === 'POST' && pathname === '/api/demo/simulate-email') {
      const body = await readBody(req);
      const businessId = body.businessId || 'company_a';
      tools.assertBusiness(businessId);
      const type = body.type || 'lead';
      const toEmail = businessId === 'company_a' ? 'hello@companya.test' : 'ops@companyb.test';

      const isCustom = body.custom && body.emailBody;
      let emailData;
      if (isCustom) {
        emailData = {
          fromName: (body.fromName || 'Test Sender').trim(),
          fromEmail: (body.fromEmail || 'sender@example.com').trim(),
          subject: (body.subject || 'Test Inquiry').trim(),
          body: body.emailBody.trim()
        };
      } else if (type === 'newsletter') {
        emailData = {
          fromName: 'Marketing Weekly',
          fromEmail: 'digest@marketingweekly.test',
          subject: '5 AI Trends You Missed This Week',
          body: 'Here is our weekly newsletter roundup. Click here to unsubscribe anytime.'
        };
      } else {
        emailData =
          businessId === 'company_a'
            ? {
              fromName: 'Maria Santos',
              fromEmail: 'maria@example.com',
              subject: 'January Program Pricing',
              body: "Hi, I'm Maria Santos. How much is your January program? Email me at maria@example.com."
            }
            : {
              fromName: 'Carlos Reyes (Metro Retail)',
              fromEmail: 'carlos@metroretail.test',
              subject: 'Q1 Operations Audit Inquiry',
              body: 'Hi Company B, Metro Retail needs a B2B operations audit. Contact me at carlos@metroretail.test.'
            };
      }

      const info = db
        .prepare(
          'INSERT INTO emails (business_id, folder, from_name, from_email, to_email, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          businessId,
          'inbox',
          emailData.fromName,
          emailData.fromEmail,
          toEmail,
          emailData.subject,
          emailData.body,
          nowIso()
        );
      logAudit(businessId, 'demo', 'simulate_email', 'success', `Injected ${type} email #${info.lastInsertRowid}`);
      return sendJson(res, 200, { ok: true, state: await getScopedState(businessId) });
    }

    if (req.method === 'POST' && pathname === '/api/demo/reset') {
      const body = await readBody(req);
      const businessId = body.businessId || 'company_a';
      resetDemoData();
      return sendJson(res, 200, { ok: true, state: await getScopedState(businessId) });
    }

    if (req.method === 'POST' && pathname === '/api/chief-of-staff/start-of-day') {
      const body = await readBody(req);
      const businessId = body.businessId || 'company_a';
      const result = orchestrator.runStartOfDay(businessId);
      return sendJson(res, 200, { result, state: await getScopedState(businessId) });
    }

    if (req.method === 'POST' && pathname === '/api/chief-of-staff/eod-report') {
      const body = await readBody(req);
      const businessId = body.businessId || 'company_a';
      const result = orchestrator.generateEodReport(businessId);
      return sendJson(res, 200, { result, state: await getScopedState(businessId) });
    }

    if (req.method === 'POST' && pathname === '/api/businesses') {
      const body = await readBody(req);
      const name = (body.name || '').trim();
      const industry = (body.industry || 'General Business').trim();
      const leadRules = (body.leadRules || 'Sender asks about a service or price and provides contact info.').trim();
      if (!name) throw new Error('Business name is required.');
      const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || `biz_${Date.now()}`;
      const existing = db.prepare('SELECT id FROM businesses WHERE id = ?').get(id);
      if (existing) throw new Error(`Business "${name}" already exists.`);
      const now = nowIso();
      db.prepare('INSERT INTO businesses (id, name, industry, lead_rules, brand_tone) VALUES (?, ?, ?, ?, ?)').run(
        id, name, industry, leadRules, 'Clear, helpful, and professional.'
      );
      const insertInt = db.prepare(
        'INSERT INTO integrations (business_id, provider, label, mode, status, config_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      insertInt.run(id, 'ghl', 'GoHighLevel (GHL) CRM', 'sandbox', 'connected', JSON.stringify({ locationId: `${id}_loc_demo` }), now);
      insertInt.run(id, 'email', 'Email (Inbox & SMTP/Gmail)', 'sandbox', 'connected', JSON.stringify({ address: `hello@${id}.test` }), now);
      insertInt.run(id, 'calendar', 'Calendar & Invites', 'sandbox', 'connected', JSON.stringify({ timezone: 'Asia/Manila' }), now);
      seedDefaultAgentsForBusiness(id);
      orchestrator.addChat(id, 'chief_of_staff', `Chief of Staff ready for ${name}. What would you like to work on today?`);
      return sendJson(res, 200, { ok: true, businessId: id, state: await getScopedState(id) });
    }

    if (req.method === 'POST' && pathname === '/api/agents') {
      const body = await readBody(req);
      const businessId = body.businessId || 'company_a';
      tools.assertBusiness(businessId);
      const name = (body.name || '').trim();
      const role = (body.role || 'Specialist Agent').trim();
      const instructions = (body.instructions || '').trim();
      const allowedTools = (body.allowedTools || 'advisory_only').trim();
      if (!name || !instructions) throw new Error('Agent name and instructions are required.');
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || `agent_${Date.now()}`;
      const exists = db.prepare('SELECT id FROM agents WHERE business_id = ? AND slug = ?').get(businessId, slug);
      if (exists) throw new Error(`Agent "${name}" already exists in this workspace.`);
      db.prepare(
        'INSERT INTO agents (business_id, slug, name, role, instructions, allowed_tools, is_core, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)'
      ).run(businessId, slug, name, role, instructions, allowedTools, 'online', nowIso());
      logAudit(businessId, 'owner', 'create_agent', 'success', `Added custom agent "${name}" (${role})`);
      return sendJson(res, 200, { ok: true, state: await getScopedState(businessId) });
    }

    const agentMatch = pathname.match(/^\/api\/agents\/(\d+)$/);
    if (req.method === 'POST' && agentMatch) {
      const agentId = Number(agentMatch[1]);
      const body = await readBody(req);
      const businessId = body.businessId || 'company_a';
      tools.assertBusiness(businessId);
      const existing = db.prepare('SELECT * FROM agents WHERE id = ? AND business_id = ?').get(agentId, businessId);
      if (!existing) throw new Error('Agent not found in this business.');
      const newName = body.name ? body.name.trim() : existing.name;
      db.prepare('UPDATE agents SET name = ?, role = ?, instructions = ?, allowed_tools = ?, status = ? WHERE id = ? AND business_id = ?').run(
        newName,
        body.role ?? existing.role,
        body.instructions ?? existing.instructions,
        body.allowedTools ?? existing.allowed_tools,
        body.status ?? existing.status,
        agentId,
        businessId
      );
      logAudit(businessId, 'owner', 'edit_agent', 'success', `Updated agent "${newName}"`);
      return sendJson(res, 200, { ok: true, state: await getScopedState(businessId) });
    }

    const agentDeleteMatch = pathname.match(/^\/api\/agents\/(\d+)\/delete$/);
    if (req.method === 'POST' && agentDeleteMatch) {
      const agentId = Number(agentDeleteMatch[1]);
      const body = await readBody(req);
      const businessId = body.businessId || 'company_a';
      tools.assertBusiness(businessId);
      const existing = db.prepare('SELECT * FROM agents WHERE id = ? AND business_id = ?').get(agentId, businessId);
      if (!existing) throw new Error('Agent not found in this business.');
      if (existing.is_core === 1) throw new Error('Core Sales and Operations agents cannot be deleted (you can pause or edit them).');
      db.prepare('DELETE FROM agents WHERE id = ? AND business_id = ?').run(agentId, businessId);
      logAudit(businessId, 'owner', 'delete_agent', 'success', `Deleted custom agent "${existing.name}"`);
      return sendJson(res, 200, { ok: true, state: await getScopedState(businessId) });
    }

    const intTestMatch = pathname.match(/^\/api\/integrations\/(\d+)\/test$/);
    if (req.method === 'POST' && intTestMatch) {
      const intId = Number(intTestMatch[1]);
      const body = await readBody(req);
      const businessId = body.businessId || 'company_a';
      const testRes = await tools.testIntegrationConnection(businessId, intId);
      return sendJson(res, 200, testRes);
    }

    const intMatch = pathname.match(/^\/api\/integrations\/(\d+)$/);
    if (req.method === 'POST' && intMatch) {
      const intId = Number(intMatch[1]);
      const body = await readBody(req);
      const businessId = body.businessId || 'company_a';
      const existingInt = db.prepare('SELECT provider FROM integrations WHERE id = ? AND business_id = ?').get(intId, businessId);
      db.prepare('UPDATE integrations SET mode = ?, config_json = ?, updated_at = ? WHERE id = ? AND business_id = ?').run(
        body.mode || 'sandbox',
        JSON.stringify(body.config || {}),
        nowIso(),
        intId,
        businessId
      );
      logAudit(businessId, 'owner', 'update_integration', 'success', `Updated integration #${intId} (${body.mode || 'sandbox'})`);
      const cookieHeader = existingInt
        ? { 'Set-Cookie': makeIntegrationCookieHeader(req, businessId, existingInt.provider, body.mode || 'sandbox', body.config || {}) }
        : {};
      return sendJson(res, 200, { ok: true, state: await getScopedState(businessId) }, cookieHeader);
    }

    // ---------- TOOL ENDPOINTS FOR LOCAL n8n WORKFLOWS ----------
    const ghlStageMatch = pathname.match(/^\/api\/tools\/ghl\/contact\/(\d+)\/stage$/);
    if (req.method === 'POST' && ghlStageMatch) {
      const contactId = Number(ghlStageMatch[1]);
      const body = await readBody(req);
      const businessId = body.businessId || 'company_a';
      const moved = await tools.ghlMoveContactStageLive(businessId, { contactId, stage: body.stage });
      return sendJson(res, 200, { ...moved, state: await getScopedState(businessId) });
    }

    const ghlPipelineStagesMatch = pathname.match(/^\/api\/tools\/ghl\/pipeline\/(\d+)\/stages$/);
    if (req.method === 'POST' && ghlPipelineStagesMatch) {
      const pipelineId = Number(ghlPipelineStagesMatch[1]);
      const body = await readBody(req);
      const businessId = body.businessId || 'company_a';
      const updated = tools.ghlUpdatePipelineStages(businessId, pipelineId, body.stages, body.renameMap || {});
      return sendJson(res, 200, { ...updated, state: await getScopedState(businessId) });
    }

    if (req.method === 'POST' && pathname === '/api/tools/ghl/pipeline') {
      const body = await readBody(req);
      const resData = tools.ghlCreatePipeline(body.businessId, body.name, body.stages);
      const verify = tools.verifyPipelineExists(body.businessId, resData.pipeline.id);
      return sendJson(res, 200, { ...resData, verification: verify });
    }

    if (req.method === 'POST' && pathname === '/api/tools/ghl/contact') {
      const body = await readBody(req);
      const resData = tools.ghlCreateContact(body.businessId, body);
      const verify = tools.verifyContactExists(body.businessId, resData.contact.email);
      return sendJson(res, 200, { ...resData, verification: verify });
    }

    if (req.method === 'GET' && pathname === '/api/tools/email/latest') {
      const businessId = reqUrl.searchParams.get('businessId') || 'company_a';
      const email = tools.emailReadLatest(businessId);
      const business = tools.assertBusiness(businessId);
      return sendJson(res, 200, { email, leadRules: business.lead_rules, brandTone: business.brand_tone });
    }

    if (req.method === 'POST' && pathname === '/api/tools/email/draft-and-queue') {
      const body = await readBody(req);
      const draft = tools.emailCreateDraft(body.businessId, body);
      const verify = tools.verifyEmailDraftExists(body.businessId, draft.id);
      const task = orchestrator.createTask({
        businessId: body.businessId,
        source: body.source || 'owner',
        title: `Send reply to ${body.toEmail}`,
        assignedAgent: 'operations',
        status: 'waiting_approval',
        resultSummary: 'Draft ready, needs approval',
        proof: verify.proof
      });
      const approval = orchestrator.createApproval({
        businessId: body.businessId,
        taskId: task.id,
        actionType: 'send_email',
        title: `Email to ${body.toEmail}`,
        summary: `Subject: ${draft.subject}`,
        payload: { draftId: draft.id, toEmail: draft.to_email, subject: draft.subject, body: draft.body }
      });
      return sendJson(res, 200, { draft, verification: verify, task, approval });
    }

    if (req.method === 'POST' && pathname === '/api/tools/tasks/record') {
      const body = await readBody(req);
      const task = orchestrator.createTask(body);
      if (body.chatMessage) {
        orchestrator.addChat(body.businessId, 'chief_of_staff', body.chatMessage);
      }
      return sendJson(res, 200, { task });
    }

    // ---------- STATIC FILES ----------
    let filePath = pathname === '/' ? '/index.html' : pathname;
    const safePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.join(PUBLIC_DIR, safePath);
    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      const ext = path.extname(fullPath);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      return fs.createReadStream(fullPath).pipe(res);
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    sendJson(res, 400, { error: err.message });
  }
};

if (require.main === module) {
  const server = http.createServer(handleRequest);
  server.listen(PORT, () => {
    console.log(`Nucleus Prototype running at http://localhost:${PORT}`);
  });
}

module.exports = handleRequest;

