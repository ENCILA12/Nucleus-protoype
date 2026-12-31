const { db, logAudit, nowIso } = require('./db');
const nodemailer = require('nodemailer');
const { ImapFlow } = require('imapflow');

function getIntegration(businessId, provider) {
  const row = db
    .prepare('SELECT * FROM integrations WHERE business_id = ? AND provider = ?')
    .get(businessId, provider);
  if (!row) return { mode: 'sandbox', config: {} };
  let config = {};
  try {
    config = JSON.parse(row.config_json || '{}');
  } catch {}
  return { ...row, mode: row.mode || 'sandbox', config };
}

async function ghlRequest(apiKey, endpoint, options = {}) {
  const res = await fetch(`https://services.leadconnectorhq.com${endpoint}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Version: '2021-07-28',
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    throw new Error(data.message || data.error || `GHL API error (${res.status})`);
  }
  return data;
}

/**
 * All tool operations are strictly isolated by businessId.
 * Company A can never read or mutate Company B's data.
 */
function assertBusiness(businessId) {
  const biz = db.prepare('SELECT * FROM businesses WHERE id = ?').get(businessId);
  if (!biz) {
    throw new Error(`Unknown business workspace: ${businessId}`);
  }
  return biz;
}

// ---------- DUMMY GHL (GoHighLevel) TOOLS ----------

function ghlCreatePipeline(businessId, name, stages) {
  assertBusiness(businessId);
  if (!name || !Array.isArray(stages) || stages.length === 0) {
    throw new Error('Pipeline name and at least one stage are required.');
  }
  const existing = db
    .prepare('SELECT * FROM ghl_pipelines WHERE business_id = ? AND LOWER(name) = LOWER(?)')
    .get(businessId, name);
  if (existing) {
    return {
      created: false,
      alreadyExisted: true,
      pipeline: { ...existing, stages: JSON.parse(existing.stages_json) }
    };
  }
  const now = nowIso();
  const info = db
    .prepare('INSERT INTO ghl_pipelines (business_id, name, stages_json, created_at) VALUES (?, ?, ?, ?)')
    .run(businessId, name, JSON.stringify(stages), now);

  logAudit(businessId, 'sales', 'ghl_create_pipeline', 'success', `Created pipeline "${name}" with ${stages.length} stages`);
  return {
    created: true,
    pipeline: {
      id: Number(info.lastInsertRowid),
      business_id: businessId,
      name,
      stages,
      created_at: now
    }
  };
}

function ghlGetPipelines(businessId) {
  assertBusiness(businessId);
  const rows = db.prepare('SELECT * FROM ghl_pipelines WHERE business_id = ? ORDER BY id DESC').all(businessId);
  return rows.map((r) => ({ ...r, stages: JSON.parse(r.stages_json) }));
}

function ghlUpdatePipelineStages(businessId, pipelineId, stages, renameMap = {}) {
  assertBusiness(businessId);
  const existing = db.prepare('SELECT * FROM ghl_pipelines WHERE id = ? AND business_id = ?').get(pipelineId, businessId);
  if (!existing) throw new Error('Pipeline not found.');
  const cleanStages = (stages || []).map((s) => String(s).trim()).filter(Boolean);
  if (cleanStages.length === 0) throw new Error('Pipeline must have at least one stage.');

  db.prepare('UPDATE ghl_pipelines SET stages_json = ? WHERE id = ? AND business_id = ?').run(
    JSON.stringify(cleanStages),
    pipelineId,
    businessId
  );

  for (const [oldName, newName] of Object.entries(renameMap || {})) {
    if (oldName && newName && oldName !== newName) {
      db.prepare('UPDATE ghl_contacts SET stage = ? WHERE business_id = ? AND (pipeline_id = ? OR pipeline_id IS NULL) AND LOWER(stage) = LOWER(?)').run(
        newName,
        businessId,
        pipelineId,
        oldName
      );
    }
  }

  logAudit(businessId, 'owner', 'ghl_update_stages', 'success', `Updated stages for "${existing.name}": ${cleanStages.join(' -> ')}`);
  return { ok: true, stages: cleanStages };
}

function ghlCreateContact(businessId, { name, email, source = 'Email Lead', notes = '', pipelineName = null, stage = 'New Lead' }) {
  assertBusiness(businessId);
  if (!name || !email) {
    throw new Error('Contact name and email are required.');
  }
  const existing = db
    .prepare('SELECT * FROM ghl_contacts WHERE business_id = ? AND LOWER(email) = LOWER(?)')
    .get(businessId, email);
  if (existing) {
    return { created: false, alreadyExisted: true, contact: existing };
  }

  let pipelineId = null;
  if (pipelineName) {
    const p = db
      .prepare('SELECT id FROM ghl_pipelines WHERE business_id = ? AND LOWER(name) = LOWER(?)')
      .get(businessId, pipelineName);
    if (p) pipelineId = p.id;
  } else {
    const latestP = db
      .prepare('SELECT id FROM ghl_pipelines WHERE business_id = ? ORDER BY id DESC LIMIT 1')
      .get(businessId);
    if (latestP) pipelineId = latestP.id;
  }

  const now = nowIso();
  const info = db
    .prepare(
      'INSERT INTO ghl_contacts (business_id, pipeline_id, stage, name, email, source, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(businessId, pipelineId, stage, name, email, source, notes, now);

  logAudit(businessId, 'sales', 'ghl_create_contact', 'success', `Created CRM contact ${name} (${email})`);
  const contact = db.prepare('SELECT * FROM ghl_contacts WHERE id = ?').get(Number(info.lastInsertRowid));
  return { created: true, contact };
}

function ghlGetContacts(businessId) {
  assertBusiness(businessId);
  return db.prepare('SELECT * FROM ghl_contacts WHERE business_id = ? ORDER BY id DESC').all(businessId);
}

function ghlMoveContactStage(businessId, { contactId = null, email = null, stage }) {
  assertBusiness(businessId);
  if (!stage) throw new Error('Target stage is required.');
  const contact = contactId
    ? db.prepare('SELECT * FROM ghl_contacts WHERE id = ? AND business_id = ?').get(contactId, businessId)
    : db.prepare('SELECT * FROM ghl_contacts WHERE LOWER(email) = LOWER(?) AND business_id = ?').get(email, businessId);
  if (!contact) return { moved: false, reason: 'Contact not found in GHL' };

  db.prepare('UPDATE ghl_contacts SET stage = ? WHERE id = ? AND business_id = ?').run(stage, contact.id, businessId);
  logAudit(businessId, 'sales', 'ghl_move_stage', 'success', `Moved ${contact.name} to "${stage}"`);
  return {
    moved: true,
    contact: db.prepare('SELECT * FROM ghl_contacts WHERE id = ?').get(contact.id)
  };
}

// ---------- DUMMY EMAIL & CALENDAR TOOLS ----------

function emailReadLatest(businessId) {
  assertBusiness(businessId);
  const email = db
    .prepare("SELECT * FROM emails WHERE business_id = ? AND folder = 'inbox' ORDER BY id DESC LIMIT 1")
    .get(businessId);
  if (!email) {
    throw new Error('No emails found in inbox.');
  }
  logAudit(businessId, 'operations', 'email_read_latest', 'success', `Read email #${email.id} from ${email.from_email}`);
  return email;
}

function emailCreateDraft(businessId, { toEmail, subject, body }) {
  assertBusiness(businessId);
  if (!toEmail || !subject || !body) {
    throw new Error('toEmail, subject, and body are required for email draft.');
  }
  const now = nowIso();
  const bizEmail = businessId === 'company_a' ? 'hello@companya.test' : 'ops@companyb.test';
  const info = db
    .prepare(
      'INSERT INTO emails (business_id, folder, from_name, from_email, to_email, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(businessId, 'draft', `${businessId === 'company_a' ? 'Company A' : 'Company B'} Team`, bizEmail, toEmail, subject, body, now);

  logAudit(businessId, 'operations', 'email_create_draft', 'success', `Drafted reply to ${toEmail} (Subject: ${subject})`);
  return db.prepare('SELECT * FROM emails WHERE id = ?').get(Number(info.lastInsertRowid));
}

function emailSendApproved(businessId, draftId) {
  assertBusiness(businessId);
  const draft = db
    .prepare("SELECT * FROM emails WHERE id = ? AND business_id = ? AND folder = 'draft'")
    .get(draftId, businessId);
  if (!draft) {
    throw new Error(`Draft #${draftId} not found or already sent for ${businessId}.`);
  }
  db.prepare("UPDATE emails SET folder = 'sent', created_at = ? WHERE id = ? AND business_id = ?").run(
    nowIso(),
    draftId,
    businessId
  );
  logAudit(businessId, 'operations', 'email_send', 'success', `Sent approved email #${draftId} to ${draft.to_email}`);
  return db.prepare('SELECT * FROM emails WHERE id = ?').get(draftId);
}

function calendarCreateMeeting(businessId, { title, attendeeName, attendeeEmail, dayLabel, timeLabel, durationMinutes }) {
  assertBusiness(businessId);
  if (!attendeeEmail || !dayLabel || !timeLabel || !durationMinutes) {
    throw new Error('attendeeEmail, dayLabel, timeLabel, and durationMinutes are required.');
  }
  const now = nowIso();
  const info = db
    .prepare(
      'INSERT INTO meetings (business_id, title, attendee_name, attendee_email, day_label, time_label, duration_minutes, invite_sent, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)'
    )
    .run(
      businessId,
      title || `Kickoff Call with ${attendeeName || attendeeEmail}`,
      attendeeName || attendeeEmail,
      attendeeEmail,
      dayLabel,
      timeLabel,
      Number(durationMinutes),
      now
    );

  logAudit(
    businessId,
    'operations',
    'calendar_create_meeting',
    'success',
    `Created ${durationMinutes}-min meeting with ${attendeeName} (${attendeeEmail}) on ${dayLabel} ${timeLabel}, invite sent`
  );
  return db.prepare('SELECT * FROM meetings WHERE id = ?').get(Number(info.lastInsertRowid));
}

// ---------- CHIEF OF STAFF INDEPENDENT VERIFICATION ----------

function verifyPipelineExists(businessId, pipelineId) {
  const row = db
    .prepare('SELECT * FROM ghl_pipelines WHERE id = ? AND business_id = ?')
    .get(pipelineId, businessId);
  if (!row) return { verified: false, reason: 'Pipeline not found in GHL' };
  const stages = JSON.parse(row.stages_json);
  return {
    verified: true,
    proof: { type: 'ghl_pipeline', id: row.id, name: row.name, stageCount: stages.length, stages },
    message: `Verified. ${row.name} created with ${stages.length} stages.`
  };
}

function verifyContactExists(businessId, email) {
  const row = db
    .prepare('SELECT * FROM ghl_contacts WHERE LOWER(email) = LOWER(?) AND business_id = ?')
    .get(email, businessId);
  if (!row) return { verified: false, reason: `Contact ${email} not found in GHL` };
  return {
    verified: true,
    proof: { type: 'ghl_contact', id: row.id, name: row.name, email: row.email },
    message: `Verified. Contact ${row.name} (${row.email}) exists in GHL.`
  };
}

function verifyEmailDraftExists(businessId, draftId) {
  const row = db
    .prepare("SELECT * FROM emails WHERE id = ? AND business_id = ? AND folder = 'draft'")
    .get(draftId, businessId);
  if (!row) return { verified: false, reason: `Draft #${draftId} not found` };
  return {
    verified: true,
    proof: { type: 'email_draft', id: row.id, to: row.to_email, subject: row.subject },
    message: `Draft ready, needs approval (To: ${row.to_email}).`
  };
}

function verifyEmailSentExists(businessId, emailId) {
  const row = db
    .prepare("SELECT * FROM emails WHERE id = ? AND business_id = ? AND folder = 'sent'")
    .get(emailId, businessId);
  if (!row) return { verified: false, reason: `Sent email #${emailId} not found` };
  return {
    verified: true,
    proof: { type: 'email_sent', id: row.id, to: row.to_email, subject: row.subject },
    message: `Verified. Email sent to ${row.to_email}.`
  };
}

function verifyMeetingExists(businessId, meetingId) {
  const row = db
    .prepare('SELECT * FROM meetings WHERE id = ? AND business_id = ? AND invite_sent = 1')
    .get(meetingId, businessId);
  if (!row) return { verified: false, reason: `Meeting #${meetingId} not found or invite not sent` };
  return {
    verified: true,
    proof: {
      type: 'calendar_meeting',
      id: row.id,
      attendee: row.attendee_email,
      day: row.day_label,
      time: row.time_label,
      durationMinutes: row.duration_minutes
    },
    message: `Verified. ${row.duration_minutes}-minute call with ${row.attendee_name}, ${row.day_label} ${row.time_label}, invite sent.`
  };
}

async function liveWebSearch(query) {
  const results = [];
  const cleanQuery = query.replace(/^(research|find|show|list|and|your|sources|for|the|top)\s+/gi, ' ').trim() || query;

  // 0. Tavily Live Web Search API (real blogs, articles, and industry sites)
  if (process.env.TAVILY_API_KEY) {
    try {
      const res = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: process.env.TAVILY_API_KEY,
          query: cleanQuery,
          search_depth: 'basic',
          max_results: 4
        })
      });
      if (res.ok) {
        const data = await res.json();
        for (const item of data.results || []) {
          if (item.url && item.title) {
            results.push({
              title: item.title,
              url: item.url,
              snippet: item.content || ''
            });
          }
        }
        if (results.length > 0) return results;
      }
    } catch {}
  }

  // 1. Wikipedia Search API fallback (free, fast, guaranteed real URLs)
  try {
    const wikiUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(cleanQuery)}&srlimit=3&format=json`;
    const res = await fetch(wikiUrl);
    if (res.ok) {
      const data = await res.json();
      for (const item of data?.query?.search || []) {
        const title = item.title;
        const snippet = item.snippet.replace(/<[^>]+>/g, '').trim();
        const url = `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`;
        results.push({ title: `${title} — Wikipedia`, url, snippet });
      }
    }
  } catch {}

  // 2. DuckDuckGo Instant Answer API (free JSON)
  try {
    const ddgUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(cleanQuery)}&format=json&no_html=1`;
    const res = await fetch(ddgUrl);
    if (res.ok) {
      const data = await res.json();
      if (data.AbstractURL && data.Heading) {
        results.push({ title: data.Heading, url: data.AbstractURL, snippet: data.AbstractText || '' });
      }
      for (const t of (data.RelatedTopics || []).slice(0, 3)) {
        if (t.FirstURL && t.Text) {
          results.push({ title: t.Text.split(' - ')[0].slice(0, 80), url: t.FirstURL, snippet: t.Text });
        }
      }
    }
  } catch {}

  // 3. Verify URLs actually return HTTP 200 (never return 404 links)
  const verified = [];
  for (const r of results) {
    if (verified.length >= 4) break;
    try {
      const chk = await fetch(r.url, { method: 'HEAD', redirect: 'follow' });
      if (chk.ok) verified.push(r);
    } catch {}
  }
  return verified;
}

// ---------- LIVE GOHIGHLEVEL (API v2) & LIVE GMAIL (IMAP/SMTP) ----------

async function ghlGetPipelinesLive(businessId) {
  const intg = getIntegration(businessId, 'ghl');
  if (intg.mode !== 'live' || !intg.config.apiKey || !intg.config.locationId) {
    return ghlGetPipelines(businessId);
  }
  const data = await ghlRequest(
    intg.config.apiKey,
    `/opportunities/pipelines?locationId=${encodeURIComponent(intg.config.locationId)}`
  );
  return (data.pipelines || []).map((p) => ({
    id: p.id,
    business_id: businessId,
    name: p.name,
    stages: (p.stages || []).map((s) => s.name),
    live: true
  }));
}

async function ghlCreatePipelineLive(businessId, name, stages) {
  const intg = getIntegration(businessId, 'ghl');
  if (intg.mode !== 'live' || !intg.config.apiKey || !intg.config.locationId) {
    return ghlCreatePipeline(businessId, name, stages);
  }
  const existingLive = await ghlGetPipelinesLive(businessId);
  const match = existingLive.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (match) {
    return { created: false, alreadyExisted: true, live: true, pipeline: match };
  }

  // Call GHL Create Pipeline endpoint (requires Version: v4 and scope: pipelines.create)
  const payload = {
    name,
    stages: (stages || ['New Lead', 'Contacted', 'Booked', 'Won', 'Lost']).map((s, idx) => ({
      name: String(s).trim(),
      position: idx,
      showInFunnel: true
    }))
  };
  const data = await ghlRequest(intg.config.apiKey, `/opportunities/pipelines?locationId=${encodeURIComponent(intg.config.locationId)}`, {
    method: 'POST',
    headers: { Version: 'v4' },
    body: JSON.stringify(payload)
  });
  const created = data.pipeline || data;
  logAudit(businessId, 'sales', 'ghl_live_create_pipeline', 'success', `Created live GHL pipeline "${name}"`);
  return {
    created: true,
    live: true,
    pipeline: {
      id: created.id || name,
      business_id: businessId,
      name: created.name || name,
      stages: (created.stages || payload.stages).map((s) => s.name || s)
    }
  };
}

async function verifyPipelineExistsLive(businessId, pipelineId, pipelineName) {
  const intg = getIntegration(businessId, 'ghl');
  if (intg.mode !== 'live' || !intg.config.apiKey || !intg.config.locationId) {
    return verifyPipelineExists(businessId, pipelineId);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const livePipelines = await ghlGetPipelinesLive(businessId);
    const found = livePipelines.find(
      (p) => p.id === pipelineId || (pipelineName && p.name.toLowerCase() === pipelineName.toLowerCase())
    );
    if (found) {
      return {
        verified: true,
        proof: { type: 'ghl_live_pipeline', id: found.id, name: found.name, stageCount: found.stages.length, stages: found.stages },
        message: `Verified in live GHL. ${found.name} exists with ${found.stages.length} stages.`
      };
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 1500));
  }
  return { verified: false, reason: `Pipeline "${pipelineName}" does not exist in live GHL.` };
}

async function ghlCreateContactLive(businessId, contactPayload) {
  const intg = getIntegration(businessId, 'ghl');
  if (intg.mode !== 'live' || !intg.config.apiKey || !intg.config.locationId) {
    return ghlCreateContact(businessId, contactPayload);
  }
  const parts = String(contactPayload.name || '').trim().split(/\s+/);
  const firstName = parts[0] || contactPayload.name;
  const lastName = parts.slice(1).join(' ') || '';
  const data = await ghlRequest(intg.config.apiKey, '/contacts/', {
    method: 'POST',
    body: JSON.stringify({
      locationId: intg.config.locationId,
      firstName,
      lastName,
      name: contactPayload.name,
      email: contactPayload.email,
      source: contactPayload.source || 'Nucleus AI'
    })
  });
  const liveContactId = data?.contact?.id || null;
  logAudit(businessId, 'sales', 'ghl_live_create_contact', 'success', `Created live GHL contact ${contactPayload.name} (${contactPayload.email})`);
  // Mirror to local table so Kanban stays in sync
  const local = ghlCreateContact(businessId, contactPayload);

  // Also create a live Opportunity in the first available GHL pipeline so it appears & moves in GHL Opportunities
  let liveOppId = null;
  if (liveContactId) {
    try {
      const pData = await ghlRequest(
        intg.config.apiKey,
        `/opportunities/pipelines?locationId=${encodeURIComponent(intg.config.locationId)}`
      );
      const firstPipeline = (pData.pipelines || [])[0];
      if (firstPipeline && (firstPipeline.stages || []).length > 0) {
        const targetStageName = contactPayload.stage || 'New Lead';
        const matchedStage =
          firstPipeline.stages.find((s) => s.name.toLowerCase() === targetStageName.toLowerCase()) ||
          firstPipeline.stages[0];
        const oppRes = await ghlRequest(intg.config.apiKey, '/opportunities/', {
          method: 'POST',
          body: JSON.stringify({
            pipelineId: firstPipeline.id,
            locationId: intg.config.locationId,
            name: contactPayload.name,
            pipelineStageId: matchedStage.id,
            status: 'open',
            contactId: liveContactId
          })
        });
        liveOppId = oppRes?.opportunity?.id || null;
        if (liveOppId && local?.contact?.id) {
          db.prepare('UPDATE ghl_contacts SET ghl_opportunity_id = ? WHERE id = ?').run(liveOppId, local.contact.id);
        }
      }
    } catch {}
  }

  return { ...local, liveId: liveContactId, liveOppId, live: true };
}

async function ghlMoveContactStageLive(businessId, { contactId = null, email = null, stage }) {
  const localRes = ghlMoveContactStage(businessId, { contactId, email, stage });
  if (!localRes.moved) return localRes;

  const intg = getIntegration(businessId, 'ghl');
  const oppId = localRes.contact?.ghl_opportunity_id;
  if (intg.mode === 'live' && intg.config.apiKey && intg.config.locationId && oppId) {
    try {
      const pData = await ghlRequest(
        intg.config.apiKey,
        `/opportunities/pipelines?locationId=${encodeURIComponent(intg.config.locationId)}`
      );
      for (const p of pData.pipelines || []) {
        const st = (p.stages || []).find((s) => s.name.toLowerCase() === stage.toLowerCase());
        if (st) {
          await ghlRequest(intg.config.apiKey, `/opportunities/${encodeURIComponent(oppId)}`, {
            method: 'PUT',
            body: JSON.stringify({ pipelineStageId: st.id })
          });
          logAudit(businessId, 'sales', 'ghl_live_move_stage', 'success', `Moved live GHL opportunity ${oppId} to "${stage}"`);
          break;
        }
      }
    } catch {}
  }
  return localRes;
}

async function verifyContactExistsLive(businessId, email, liveId = null) {
  const intg = getIntegration(businessId, 'ghl');
  if (intg.mode !== 'live' || !intg.config.apiKey || !intg.config.locationId) {
    return verifyContactExists(businessId, email);
  }
  if (liveId) {
    try {
      const direct = await ghlRequest(intg.config.apiKey, `/contacts/${encodeURIComponent(liveId)}`);
      const c = direct.contact || direct;
      if (c && c.id) {
        return {
          verified: true,
          proof: { type: 'ghl_live_contact', id: c.id, email: c.email || email, locationId: intg.config.locationId },
          message: `Verified in live GHL. Contact ${c.contactName || c.firstName || email} (${c.email || email}) exists.`
        };
      }
    } catch {}
  }
  const data = await ghlRequest(
    intg.config.apiKey,
    `/contacts/?locationId=${encodeURIComponent(intg.config.locationId)}&query=${encodeURIComponent(email)}`
  );
  const found = (data.contacts || []).find((c) => (c.email || '').toLowerCase() === email.toLowerCase());
  if (!found) return { verified: false, reason: `Contact ${email} not found in live GHL` };
  return {
    verified: true,
    proof: { type: 'ghl_live_contact', id: found.id, email: found.email, locationId: intg.config.locationId },
    message: `Verified in live GHL. Contact ${found.contactName || email} (${found.email}) exists.`
  };
}

async function getGoogleAccessToken(businessId, config) {
  if (config.oauthRefreshToken && process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    try {
      const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: process.env.GOOGLE_CLIENT_ID,
          client_secret: process.env.GOOGLE_CLIENT_SECRET,
          refresh_token: config.oauthRefreshToken,
          grant_type: 'refresh_token'
        })
      });
      if (res.ok) {
        const data = await res.json();
        if (data.access_token) return data.access_token;
      }
    } catch {}
  }
  return config.oauthAccessToken;
}

async function emailListLive(businessId) {
  const intg = getIntegration(businessId, 'email');
  if (intg.mode !== 'live' || intg.config.authType !== 'oauth2' || (!intg.config.oauthAccessToken && !intg.config.oauthRefreshToken)) {
    return null;
  }
  const token = await getGoogleAccessToken(businessId, intg.config);
  const listRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=5&q=in:inbox', {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!listRes.ok) return null;
  const listData = await listRes.json();
  const msgs = listData?.messages || [];
  const liveEmails = [];
  for (const m of msgs) {
    try {
      const mRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!mRes.ok) continue;
      const mData = await mRes.json();
      const headers = mData?.payload?.headers || [];
      const getH = (n) => (headers.find((h) => h.name.toLowerCase() === n.toLowerCase()) || {}).value || '';
      const fromRaw = getH('From');
      const matchFrom = fromRaw.match(/^(?:"?([^"]*)"?\s)?<?([^\s<>]+@[^\s<>]+)>?$/);
      liveEmails.push({
        id: m.id,
        folder: 'inbox',
        from_name: (matchFrom && matchFrom[1] ? matchFrom[1] : fromRaw).trim(),
        from_email: (matchFrom && matchFrom[2] ? matchFrom[2] : fromRaw).trim(),
        to_email: intg.config.address || 'me@gmail.com',
        subject: getH('Subject') || '(No Subject)',
        body: mData.snippet || ''
      });
    } catch {}
  }
  const localDraftsAndSent = db
    .prepare("SELECT * FROM emails WHERE business_id = ? AND folder IN ('draft', 'sent') ORDER BY id DESC LIMIT 10")
    .all(businessId);
  return [...localDraftsAndSent, ...liveEmails];
}

async function calendarListLive(businessId) {
  const intg = getIntegration(businessId, 'email');
  if (intg.mode !== 'live' || intg.config.authType !== 'oauth2' || (!intg.config.oauthAccessToken && !intg.config.oauthRefreshToken)) {
    return null;
  }
  try {
    const token = await getGoogleAccessToken(businessId, intg.config);
    const now = new Date().toISOString();
    const res = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=5&singleEvents=true&orderBy=startTime&timeMin=${encodeURIComponent(now)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok) return null;
    const data = await res.json();
    return (data.items || []).map((ev) => ({
      id: ev.id,
      title: ev.summary || '(No Title)',
      day_label: (ev.start?.dateTime || ev.start?.date || '').slice(0, 10),
      time_label: ev.start?.dateTime ? new Date(ev.start.dateTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'All day',
      duration_minutes: 30,
      attendee_email: (ev.attendees && ev.attendees[0]?.email) || intg.config.address || '',
      live: true
    }));
  } catch {
    return null;
  }
}

async function emailReadLatestLive(businessId) {
  const intg = getIntegration(businessId, 'email');
  if (intg.mode !== 'live') {
    return emailReadLatest(businessId);
  }

  // Path A: 1-Click Google OAuth2 (Gmail REST API)
  if (intg.config.authType === 'oauth2' && (intg.config.oauthAccessToken || intg.config.oauthRefreshToken)) {
    const token = await getGoogleAccessToken(businessId, intg.config);
    const listRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q=in:inbox', {
      headers: { Authorization: `Bearer ${token}` }
    });
    const listData = await listRes.json();
    const msgId = listData?.messages?.[0]?.id;
    if (!msgId) throw new Error('Live Gmail inbox is empty.');

    const msgRes = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${msgId}?format=full`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const msgData = await msgRes.json();
    const headers = msgData?.payload?.headers || [];
    const getH = (n) => (headers.find((h) => h.name.toLowerCase() === n.toLowerCase()) || {}).value || '';
    const fromRaw = getH('From');
    const matchFrom = fromRaw.match(/^(?:"?([^"]*)"?\s)?<?([^\s<>]+@[^\s<>]+)>?$/);
    const fromName = (matchFrom && matchFrom[1] ? matchFrom[1] : fromRaw).trim();
    const fromEmail = (matchFrom && matchFrom[2] ? matchFrom[2] : fromRaw).trim();
    const subject = getH('Subject') || '(No Subject)';
    const body = msgData.snippet || subject;

    const info = db
      .prepare('INSERT INTO emails (business_id, folder, from_name, from_email, to_email, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(businessId, 'inbox', fromName, fromEmail, intg.config.address || 'me@gmail.com', subject, body, nowIso());
    logAudit(businessId, 'operations', 'gmail_oauth_read', 'success', `Read live Gmail from ${fromEmail}`);
    return db.prepare('SELECT * FROM emails WHERE id = ?').get(Number(info.lastInsertRowid));
  }

  // Path B: IMAP App Password fallback
  if (!intg.config.address || !intg.config.appPassword) {
    return emailReadLatest(businessId);
  }
  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user: intg.config.address, pass: intg.config.appPassword },
    logger: false
  });
  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  try {
    const msg = await client.fetchOne('*', { envelope: true, source: true });
    if (!msg) throw new Error('Live Gmail inbox is empty.');
    const fromObj = msg.envelope?.from?.[0] || {};
    const fromEmail = fromObj.address || 'unknown@sender.test';
    const fromName = fromObj.name || fromEmail;
    const subject = msg.envelope?.subject || '(No Subject)';
    const rawSource = msg.source ? msg.source.toString('utf8') : '';
    const bodyPart = rawSource.split(/\r?\n\r?\n/).slice(1).join('\n\n').replace(/<[^>]+>/g, ' ').trim().slice(0, 1500);

    const now = nowIso();
    const info = db
      .prepare(
        'INSERT INTO emails (business_id, folder, from_name, from_email, to_email, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(businessId, 'inbox', fromName, fromEmail, intg.config.address, subject, bodyPart || subject, now);
    logAudit(businessId, 'operations', 'gmail_live_read', 'success', `Read live Gmail from ${fromEmail}`);
    return db.prepare('SELECT * FROM emails WHERE id = ?').get(Number(info.lastInsertRowid));
  } finally {
    lock.release();
    await client.logout();
  }
}

async function emailSendApprovedLive(businessId, draftId) {
  const intg = getIntegration(businessId, 'email');
  const draft = db
    .prepare("SELECT * FROM emails WHERE id = ? AND business_id = ? AND folder = 'draft'")
    .get(draftId, businessId);
  if (!draft) throw new Error(`Draft #${draftId} not found or already sent.`);

  if (intg.mode === 'live' && intg.config.authType === 'oauth2' && (intg.config.oauthAccessToken || intg.config.oauthRefreshToken)) {
    const token = await getGoogleAccessToken(businessId, intg.config);
    const rawEmail = [
      `To: ${draft.to_email}`,
      `Subject: ${draft.subject}`,
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      draft.body
    ].join('\r\n');
    const encoded = Buffer.from(rawEmail).toString('base64url');
    const sendRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw: encoded })
    });
    if (!sendRes.ok) {
      const errData = await sendRes.json().catch(() => ({}));
      throw new Error(errData?.error?.message || `Gmail send failed (${sendRes.status})`);
    }
    logAudit(businessId, 'operations', 'gmail_oauth_send', 'success', `Sent live Gmail to ${draft.to_email}`);
  } else if (intg.mode === 'live' && intg.config.address && intg.config.appPassword) {
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: intg.config.address, pass: intg.config.appPassword }
    });
    await transporter.sendMail({
      from: intg.config.address,
      to: draft.to_email,
      subject: draft.subject,
      text: draft.body
    });
    logAudit(businessId, 'operations', 'gmail_live_send', 'success', `Sent live Gmail to ${draft.to_email}`);
  }
  return emailSendApproved(businessId, draftId);
}

async function testIntegrationConnection(businessId, intId) {
  const row = db.prepare('SELECT * FROM integrations WHERE id = ? AND business_id = ?').get(intId, businessId);
  if (!row) throw new Error('Integration not found.');
  const config = JSON.parse(row.config_json || '{}');
  if (row.mode !== 'live') {
    return { ok: true, message: `${row.label} is active in Sandbox mode.` };
  }
  if (row.provider === 'ghl') {
    if (!config.apiKey || !config.locationId) throw new Error('GHL API Key (Private Integration Token) and Location ID are required.');
    const data = await ghlRequest(config.apiKey, `/opportunities/pipelines?locationId=${encodeURIComponent(config.locationId)}`);
    return { ok: true, message: `Connected to live GHL! Found ${(data.pipelines || []).length} pipeline(s).` };
  }
  if (row.provider === 'email') {
    if (config.authType === 'oauth2' && (config.oauthAccessToken || config.oauthRefreshToken)) {
      const token = await getGoogleAccessToken(businessId, config);
      const uRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!uRes.ok) throw new Error('Google OAuth token expired. Please click Connect with Google again.');
      const profile = await uRes.json();
      return { ok: true, message: `Connected to live Gmail (${profile.emailAddress}) via OAuth!` };
    }
    if (!config.address || !config.appPassword) throw new Error('Click "Connect with Google" or enter Gmail + App Password.');
    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: config.address, pass: config.appPassword }
    });
    await transporter.verify();
    return { ok: true, message: `Connected to live Gmail SMTP (${config.address})!` };
  }
  return { ok: true, message: `${row.label} configuration saved.` };
}

module.exports = {
  assertBusiness,
  ghlCreatePipeline,
  ghlGetPipelines,
  ghlUpdatePipelineStages,
  ghlCreateContact,
  ghlGetContacts,
  ghlMoveContactStage,
  emailReadLatest,
  emailCreateDraft,
  emailSendApproved,
  calendarCreateMeeting,
  verifyPipelineExists,
  verifyContactExists,
  verifyEmailDraftExists,
  verifyEmailSentExists,
  verifyMeetingExists,
  liveWebSearch,
  getIntegration,
  ghlCreatePipelineLive,
  verifyPipelineExistsLive,
  ghlCreateContactLive,
  ghlMoveContactStageLive,
  verifyContactExistsLive,
  ghlGetPipelinesLive,
  emailReadLatestLive,
  emailListLive,
  calendarListLive,
  emailSendApprovedLive,
  testIntegrationConnection
};

