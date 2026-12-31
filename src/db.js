const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const dataDir = process.env.VERCEL ? '/tmp' : path.join(__dirname, '..', 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = process.env.NUCLEUS_DB_PATH || path.join(dataDir, 'nucleus.db');
const db = new DatabaseSync(dbPath);

function initDb() {
  db.exec(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS businesses (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      industry TEXT NOT NULL,
      lead_rules TEXT NOT NULL,
      brand_tone TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ghl_pipelines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id TEXT NOT NULL,
      name TEXT NOT NULL,
      stages_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ghl_contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id TEXT NOT NULL,
      pipeline_id INTEGER,
      stage TEXT,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      source TEXT,
      notes TEXT,
      ghl_opportunity_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS emails (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id TEXT NOT NULL,
      folder TEXT NOT NULL,
      from_name TEXT NOT NULL,
      from_email TEXT NOT NULL,
      to_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS meetings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id TEXT NOT NULL,
      title TEXT NOT NULL,
      attendee_name TEXT NOT NULL,
      attendee_email TEXT NOT NULL,
      day_label TEXT NOT NULL,
      time_label TEXT NOT NULL,
      duration_minutes INTEGER NOT NULL,
      invite_sent INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id TEXT NOT NULL,
      parent_task_id INTEGER,
      source TEXT NOT NULL,
      title TEXT NOT NULL,
      details TEXT,
      priority INTEGER DEFAULT 1,
      due TEXT DEFAULT 'Today',
      assigned_agent TEXT NOT NULL,
      status TEXT NOT NULL,
      missing_question TEXT,
      result_summary TEXT,
      proof_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id TEXT NOT NULL,
      task_id INTEGER NOT NULL,
      action_type TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      details TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS integrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      label TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'sandbox',
      status TEXT NOT NULL DEFAULT 'connected',
      config_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      business_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      instructions TEXT NOT NULL,
      allowed_tools TEXT NOT NULL,
      is_core INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'online',
      created_at TEXT NOT NULL
    );
  `);

  try {
    db.exec('ALTER TABLE ghl_contacts ADD COLUMN ghl_opportunity_id TEXT');
  } catch {}

  const count = db.prepare('SELECT COUNT(*) as c FROM businesses').get().c;
  if (count === 0) {
    seedInitialData();
  } else {
    const intCount = db.prepare('SELECT COUNT(*) as c FROM integrations').get().c;
    if (intCount === 0) {
      const now = nowIso();
      const bizList = db.prepare('SELECT id FROM businesses').all();
      const insertInt = db.prepare(
        'INSERT INTO integrations (business_id, provider, label, mode, status, config_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      );
      for (const b of bizList) {
        insertInt.run(b.id, 'ghl', 'GoHighLevel (GHL) CRM', 'sandbox', 'connected', JSON.stringify({ locationId: `${b.id}_loc_demo` }), now);
        insertInt.run(b.id, 'email', 'Email (Inbox & SMTP/Gmail)', 'sandbox', 'connected', JSON.stringify({ address: `hello@${b.id}.test` }), now);
        insertInt.run(b.id, 'calendar', 'Calendar & Invites', 'sandbox', 'connected', JSON.stringify({ timezone: 'Asia/Manila' }), now);
      }
    }
    const agentCount = db.prepare('SELECT COUNT(*) as c FROM agents').get().c;
    if (agentCount === 0) {
      const bizList = db.prepare('SELECT id FROM businesses').all();
      for (const b of bizList) {
        seedDefaultAgentsForBusiness(b.id);
      }
    }
  }
}

function seedDefaultAgentsForBusiness(businessId) {
  const now = nowIso();
  const insertAgent = db.prepare(
    'INSERT INTO agents (business_id, slug, name, role, instructions, allowed_tools, is_core, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  insertAgent.run(
    businessId,
    'sales',
    'Sales',
    'Lead & Pipeline Agent',
    'Qualify inbound leads using the company lead rules. Create GHL pipelines and save qualified contacts.',
    'ghl_pipeline, ghl_contact',
    1,
    'online',
    now
  );
  insertAgent.run(
    businessId,
    'operations',
    'Operations',
    'Email & Calendar Agent',
    'Read latest emails, draft helpful replies in the company brand tone, and schedule meetings. Always queue sensitive sends for approval.',
    'email_read, email_draft, calendar_meeting',
    1,
    'online',
    now
  );
}

function nowIso() {
  return new Date().toISOString();
}

function seedInitialData() {
  const now = nowIso();

  // Two strictly isolated businesses
  const insertBiz = db.prepare(
    'INSERT INTO businesses (id, name, industry, lead_rules, brand_tone) VALUES (?, ?, ?, ?, ?)'
  );
  insertBiz.run(
    'company_a',
    'Company A',
    'Fitness & Coaching Programs',
    'The sender asks about a service or price and gives a way to contact them. If unsure, ask the owner.',
    'Warm, concise, helpful, and direct.'
  );
  insertBiz.run(
    'company_b',
    'Company B',
    'B2B Operations Consulting',
    'The sender requests a B2B audit or consultation and includes a company name and phone or email.',
    'Formal, executive, and data-driven.'
  );

  // Pre-seed Company A Dummy Email Inbox (Maria Santos as latest email for Flow 3)
  const insertEmail = db.prepare(
    'INSERT INTO emails (business_id, folder, from_name, from_email, to_email, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  insertEmail.run(
    'company_a',
    'inbox',
    'Weekly SaaS Digest',
    'newsletter@saasdigest.io',
    'hello@companya.test',
    'Top 10 Marketing Trends for 2027',
    'Welcome to our weekly newsletter! Unsubscribe anytime. Read more on our blog.',
    new Date(Date.now() - 3600_000).toISOString()
  );
  insertEmail.run(
    'company_a',
    'inbox',
    'Maria Santos',
    'maria@example.com',
    'hello@companya.test',
    'January Program Inquiry',
    "Hi, I'm Maria Santos. How much is your January program? Email me at maria@example.com.",
    now
  );

  // Pre-seed Company B completely separate data so tenant isolation is obvious
  insertEmail.run(
    'company_b',
    'inbox',
    'David Chen (Acme Logistics)',
    'd.chen@acmelogistics.test',
    'ops@companyb.test',
    'Operations Audit Request',
    'Hello Company B team, Acme Logistics is looking for a Q1 operations audit. Reach me at d.chen@acmelogistics.test.',
    now
  );

  db.prepare(
    'INSERT INTO ghl_pipelines (business_id, name, stages_json, created_at) VALUES (?, ?, ?, ?)'
  ).run(
    'company_b',
    'Company B Enterprise Pipeline',
    JSON.stringify(['Discovery', 'Audit Scoped', 'Proposal Sent', 'Signed']),
    now
  );

  db.prepare(
    'INSERT INTO ghl_contacts (business_id, pipeline_id, stage, name, email, source, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    'company_b',
    1,
    'Discovery',
    'Elena Rostova',
    'elena@nordicfreight.test',
    'Referral',
    'Interested in Q1 warehouse consulting',
    now
  );

  db.prepare(
    'INSERT INTO chat_messages (business_id, role, content, created_at) VALUES (?, ?, ?, ?)'
  ).run(
    'company_a',
    'chief_of_staff',
    'Chief of Staff ready for Company A. What would you like to work on today?',
    now
  );

  db.prepare(
    'INSERT INTO chat_messages (business_id, role, content, created_at) VALUES (?, ?, ?, ?)'
  ).run(
    'company_b',
    'chief_of_staff',
    'Chief of Staff ready for Company B. What would you like to work on today?',
    now
  );

  // Per-business built-in integrations (no n8n required)
  const insertInt = db.prepare(
    'INSERT INTO integrations (business_id, provider, label, mode, status, config_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  for (const bizId of ['company_a', 'company_b']) {
    insertInt.run(bizId, 'ghl', 'GoHighLevel (GHL) CRM', 'sandbox', 'connected', JSON.stringify({ locationId: `${bizId}_loc_demo` }), now);
    insertInt.run(bizId, 'email', 'Email (Inbox & SMTP/Gmail)', 'sandbox', 'connected', JSON.stringify({ address: bizId === 'company_a' ? 'hello@companya.test' : 'ops@companyb.test' }), now);
    insertInt.run(bizId, 'calendar', 'Calendar & Invites', 'sandbox', 'connected', JSON.stringify({ timezone: 'Asia/Manila' }), now);
    seedDefaultAgentsForBusiness(bizId);
  }
}

function resetDemoData() {
  db.exec(`
    DELETE FROM agents;
    DELETE FROM integrations;
    DELETE FROM ghl_pipelines;
    DELETE FROM ghl_contacts;
    DELETE FROM emails;
    DELETE FROM meetings;
    DELETE FROM tasks;
    DELETE FROM approvals;
    DELETE FROM audit_logs;
    DELETE FROM chat_messages;
    DELETE FROM businesses;
  `);
  seedInitialData();
}

function logAudit(businessId, actor, action, status, details) {
  db.prepare(
    'INSERT INTO audit_logs (business_id, actor, action, status, details, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(businessId, actor, action, status, details, nowIso());
}

module.exports = {
  db,
  initDb,
  resetDemoData,
  seedDefaultAgentsForBusiness,
  logAudit,
  nowIso
};

