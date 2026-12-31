const urlParams = new URLSearchParams(window.location.search);
let activeBusinessId = urlParams.get('businessId') || localStorage.getItem('nucleus_active_biz') || 'company_a';
localStorage.setItem('nucleus_active_biz', activeBusinessId);
let currentState = null;
let isBusy = false;
let editingPipelineId = null;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatChatContent(text) {
  let html = esc(text);
  // Markdown links [Title](https://...)
  html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer" class="chat-link">$1</a>');
  // Bare URLs
  html = html.replace(/(^|[\s(>])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer" class="chat-link">$2</a>');
  // Bold **text**
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  // Headings ### Title
  html = html.replace(/^#{1,3}\s+(.+)$/gm, '<div class="chat-heading">$1</div>');
  // Newlines
  html = html.replace(/\n/g, '<br>');
  return html;
}

function statusBadge(status) {
  const map = {
    verified: ['badge-ok', 'Verified'],
    not_a_lead: ['badge-info', 'Not a lead'],
    waiting_approval: ['badge-warn', 'Needs approval'],
    needs_details: ['badge-warn', 'Needs details'],
    pending: ['badge-info', 'Pending'],
    failed: ['badge-err', 'Failed'],
    blocked: ['badge-err', 'Blocked'],
    rejected: ['badge-err', 'Rejected']
  };
  const [cls, label] = map[status] || ['badge-info', status];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

async function fetchState() {
  const res = await fetch(`/api/state?businessId=${encodeURIComponent(activeBusinessId)}`);
  currentState = await res.json();
  renderAll();
}

function renderAll() {
  if (!currentState) return;
  const s = currentState;

  // Company Switcher with live connection indicator (0/2, 1/2, 2/2)
  const switcher = document.getElementById('companySwitcher');
  switcher.innerHTML = (s.companyMap || s.businesses)
    .map((b) => {
      const lc = b.liveCount || 0;
      const dotColor = lc === 2 ? '#10b981' : lc === 1 ? '#f59e0b' : '#94a3b8';
      return `<button class="company-tab ${b.id === activeBusinessId ? 'active' : ''}" data-biz="${esc(b.id)}" title="${lc}/2 live apps connected (GHL & Gmail)">
        <span style="display:inline-block;width:7px;height:7px;border-radius:50%;background:${dotColor};margin-right:5px"></span>${esc(b.name)} <span style="font-size:10.5px;opacity:0.75">(${lc}/2)</span>
      </button>`;
    })
    .join('');
  switcher.querySelectorAll('.company-tab').forEach((btn) => {
    btn.onclick = () => {
      activeBusinessId = btn.dataset.biz;
      localStorage.setItem('nucleus_active_biz', activeBusinessId);
      fetchState();
    };
  });

  document.querySelectorAll('.activeBizName').forEach((el) => (el.textContent = s.business.name));
  document.getElementById('sidebarBizIndustry').textContent = s.business.industry;
  document.getElementById('engineBadge').textContent = `Nucleus Engine · ${s.config.groqModel}`;

  document.getElementById('ghlCount').textContent = s.ghl.pipelines.length + s.ghl.contacts.length;
  document.getElementById('emailCount').textContent = s.emails.length;
  document.getElementById('workforceCount').textContent = (s.agents || []).length;

  // KPI Strip
  document.getElementById('scoreBig').textContent =
    s.report.scorePercent === null ? 'Unknown' : `${s.report.scorePercent}%`;
  document.getElementById('kpiVerified').textContent = s.report.verified;
  document.getElementById('kpiApproval').textContent = s.report.waitingApproval;
  document.getElementById('kpiBlocked').textContent = s.report.needsDetails + s.report.failed;

  // Chat (both main & floating drawer, with agent sender labels)
  const roleLabel = (role) => {
    if (role === 'owner') return '';
    if (role === 'sales') return 'Sales Agent';
    if (role === 'operations') return 'Operations Agent';
    if (role === 'chief_of_staff') return 'Chief of Staff';
    if (role === 'nucleus') return 'Nucleus (General)';
    return `${role.charAt(0).toUpperCase() + role.slice(1)} Agent`;
  };
  const chatHtml = s.chat
    .map((m, idx) => {
      const isOwner = m.role === 'owner';
      const label = roleLabel(m.role);
      const isLong = !isOwner && (m.content || '').length > 200;
      return `<div class="chat-msg ${isOwner ? 'owner' : 'agent'}">
        ${!isOwner ? `<div class="chat-sender">${esc(label)}</div>` : ''}
        <div class="chat-body">${isOwner ? esc(m.content) : formatChatContent(m.content)}</div>
        ${isLong ? `<button class="btn-expand" onclick="openChatReader(${idx})">Expand ↗</button>` : ''}
      </div>`;
    })
    .join('');
  ['chatBox', 'drawerChatBox'].forEach((id) => {
    const el = document.getElementById(id);
    el.innerHTML = chatHtml;
    el.scrollTop = el.scrollHeight;
  });

  // Live Agent Trace (based on latest task)
  const traceBar = document.getElementById('agentTraceBar');
  const latestTask = s.tasks[0];
  if (latestTask) {
    const agentLabel = latestTask.assigned_agent === 'sales' ? 'Sales Agent' : 'Operations Agent';
    const cosLabel =
      latestTask.status === 'verified'
        ? 'Chief of Staff: Verified'
        : latestTask.status === 'waiting_approval'
          ? 'Approval Gate: Waiting'
          : latestTask.status === 'needs_details'
            ? 'Blocked: Needs Details'
            : `Chief of Staff: ${latestTask.status}`;
    traceBar.innerHTML = `
      <span class="trace-step active"><span class="trace-dot"></span> Nucleus Routed</span>
      <span class="trace-arrow">→</span>
      <span class="trace-step active">${esc(agentLabel)}</span>
      <span class="trace-arrow">→</span>
      <span class="trace-step active">${esc(cosLabel)}</span>
    `;
  }

  // Company Map (shows GHL + Gmail connection status per business)
  document.getElementById('companyMapGrid').innerHTML = (s.companyMap || [])
    .map(
      (b) => `
      <div class="card" style="cursor:pointer; ${b.id === activeBusinessId ? 'border-color: var(--primary);' : ''}" onclick="switchCompany('${esc(b.id)}')">
        <div class="card-head">
          <div>
            <h3>${esc(b.name)}</h3>
            <p class="card-sub">${esc(b.industry)}</p>
          </div>
          <span class="badge ${b.id === activeBusinessId ? 'badge-info' : 'badge-ok'}">${b.id === activeBusinessId ? 'Active' : 'Switch →'}</span>
        </div>
        <div class="row-gap" style="flex-wrap:wrap; margin-bottom:10px">
          <span class="badge ${b.liveGhl ? 'badge-ok' : 'badge-warn'}">${b.liveGhl ? '✓ GHL Live' : '○ GHL Not Connected'}</span>
          <span class="badge ${b.liveEmail ? 'badge-ok' : 'badge-warn'}">${b.liveEmail ? `✓ Gmail: ${esc(b.liveEmailAddr || 'Live')}` : '○ Gmail Not Connected'}</span>
        </div>
        <div class="row-between hint">
          <span>${b.pipelinesCount} pipelines · ${b.contactsCount} contacts</span>
          <strong>${b.scorePercent === null ? 'Score: Unknown' : `${b.scorePercent}% verified`}</strong>
        </div>
      </div>`
    )
    .join('');
  const approvalsCard = document.getElementById('approvalsCard');
  document.getElementById('approvalBadge').textContent = `${s.approvals.length} pending`;
  approvalsCard.style.display = s.approvals.length === 0 ? 'none' : 'block';
  document.getElementById('approvalsList').innerHTML = s.approvals
    .map((a) => {
      let payload = {};
      try { payload = JSON.parse(a.payload_json || '{}'); } catch { }
      const previewHtml =
        a.action_type === 'send_email'
          ? `
            <div class="approval-preview">
              <div class="approval-meta"><strong>To:</strong> ${esc(payload.toEmail || '')} · <strong>Subject:</strong></div>
              <input type="text" class="approval-edit-input" id="app-subj-${a.id}" value="${esc(payload.subject || '')}" />
              <textarea class="approval-edit-textarea" id="app-body-${a.id}" rows="4">${esc(payload.body || '')}</textarea>
            </div>`
          : `
            <div class="approval-preview">
              <div class="approval-meta">
                <strong>Attendee:</strong> ${esc(payload.attendeeEmail || '')} ·
                <strong>When:</strong> ${esc(payload.dayLabel || '')} at ${esc(payload.timeLabel || '')} (${esc(payload.durationMinutes || '')} mins)
              </div>
            </div>`;
      return `
        <div class="approval-card">
          <div class="approval-row-top">
            <div>
              <div class="approval-title">${esc(a.title)}</div>
              <div class="approval-sub">${esc(a.summary)}</div>
            </div>
            <div class="row-gap">
              <button class="btn btn-ok btn-sm" onclick="decideApproval(${a.id}, 'approve', '${esc(a.action_type)}')">Approve &amp; Send</button>
              <button class="btn btn-danger btn-sm" onclick="decideApproval(${a.id}, 'reject', '${esc(a.action_type)}')">Reject</button>
            </div>
          </div>
          ${previewHtml}
        </div>`;
    })
    .join('');

  // Tasks Table
  document.getElementById('tasksCountLabel').textContent = `${s.tasks.length} task${s.tasks.length === 1 ? '' : 's'}`;
  document.getElementById('tasksTableBody').innerHTML =
    s.tasks.length === 0
      ? `<tr><td colspan="4" class="muted">No tasks yet for ${esc(s.business.name)}. Use Voyage, Chief of Staff, or Demo Presets.</td></tr>`
      : s.tasks
        .map(
          (t) => `
          <tr>
            <td><strong>${esc(t.title)}</strong>${t.details ? `<div class="hint">${esc(t.details)}</div>` : ''}</td>
            <td>${esc(t.assigned_agent)}</td>
            <td>${statusBadge(t.status)}</td>
            <td class="hint">
              ${esc((t.missing_question || t.result_summary || '—').slice(0, 140))}${(t.result_summary || '').length > 140 ? `... <button class="btn-expand" onclick="openTaskReader(${t.id})">Expand ↗</button>` : ''}
            </td>
          </tr>`
        )
        .join('');

  // Workforce View (Trainable, Editable, Deletable Agents + Allowed Tools Checkboxes)
  const allTools = [
    { key: 'ghl_pipeline', label: 'GHL Pipeline' },
    { key: 'ghl_contact', label: 'GHL Contact' },
    { key: 'email_read', label: 'Read Email' },
    { key: 'email_draft', label: 'Draft Email' },
    { key: 'calendar_meeting', label: 'Calendar' }
  ];
  document.getElementById('workforceGrid').innerHTML = (s.agents || [])
    .map((ag) => {
      const count = s.tasks.filter((t) => t.assigned_agent === ag.slug).length;
      const isOnline = ag.status === 'online';
      const nextStatus = isOnline ? 'paused' : 'online';
      const activeTools = (ag.allowed_tools || '').split(',').map((t) => t.trim());
      const toolChecks = allTools
        .map(
          (tl) =>
            `<label class="checkbox-row hint"><input type="checkbox" class="agent-tool-${ag.id}" value="${tl.key}" ${
              activeTools.includes(tl.key) ? 'checked' : ''
            } /> ${tl.label}</label>`
        )
        .join('');
      return `
        <div class="card">
          <div class="card-head">
            <div style="flex:1">
              <div class="row-gap" style="margin-bottom:6px">
                <input type="text" class="approval-edit-input" id="agent-name-${ag.id}" value="${esc(ag.name)}" style="font-weight:700; max-width:160px" />
                <input type="text" class="approval-edit-input" id="agent-role-${ag.id}" value="${esc(ag.role)}" />
              </div>
              <div class="hint">${count} tasks</div>
            </div>
            <span class="badge ${isOnline ? 'badge-ok' : 'badge-warn'}">${isOnline ? 'Online' : 'Paused'}</span>
          </div>
          <textarea class="approval-edit-textarea" id="agent-inst-${ag.id}" rows="3">${esc(ag.instructions)}</textarea>
          <div class="row-gap" style="flex-wrap:wrap; margin-top:8px">
            <span class="hint"><strong>Tools:</strong></span>
            ${toolChecks}
          </div>
          <div class="form-foot" style="margin-top:10px">
            <div class="row-gap">
              <button class="btn btn-ghost btn-sm" onclick="toggleAgentStatus(${ag.id}, '${nextStatus}')">${isOnline ? 'Pause' : 'Resume'}</button>
              ${ag.is_core === 0 ? `<button class="btn btn-danger btn-sm" onclick="deleteAgent(${ag.id}, '${esc(ag.name)}')">Delete</button>` : ''}
            </div>
            <button class="btn btn-primary btn-sm" onclick="saveAgentTraining(${ag.id})">Save Changes</button>
          </div>
        </div>`;
    })
    .join('');

  // GHL Visual Kanban
  const kanbanArea = document.getElementById('ghlKanbanArea');
  if (s.ghl.pipelines.length === 0) {
    kanbanArea.innerHTML = `<div class="card"><div class="hint">No GHL pipelines created yet for ${esc(s.business.name)}. Run Flow 1 to create one.</div></div>`;
  } else {
    kanbanArea.innerHTML = s.ghl.pipelines
      .map((p) => {
        const cols = p.stages
          .map((stage) => {
            const stageContacts = s.ghl.contacts.filter(
              (c) => (c.pipeline_id === p.id || !c.pipeline_id) && (c.stage || 'New Lead').toLowerCase() === stage.toLowerCase()
            );
            return `
              <div class="kanban-col" ondragover="event.preventDefault()" ondrop="dropContactStage(event, '${esc(stage)}')">
                <div class="kanban-col-head">
                  <span>${esc(stage)}</span>
                  <span class="pill-count">${stageContacts.length}</span>
                </div>
                ${stageContacts.length === 0
                ? `<div class="hint" style="font-size:11.5px">Drop here</div>`
                : stageContacts
                  .map(
                    (c) => `
                        <div class="kanban-card" draggable="true" ondragstart="event.dataTransfer.setData('text/plain', '${c.id}')">
                          <div class="kanban-card-name">${esc(c.name)}</div>
                          <div class="kanban-card-sub">${esc(c.email)}</div>
                          <select class="approval-edit-input" style="margin-top:6px;width:100%" onchange="moveContactStage(${c.id}, this.value)">
                            ${p.stages.map((st) => `<option value="${esc(st)}" ${st.toLowerCase() === (c.stage || 'New Lead').toLowerCase() ? 'selected' : ''}>${esc(st)}</option>`).join('')}
                          </select>
                        </div>`
                  )
                  .join('')
              }
              </div>`;
          })
          .join('');
        const isEditing = editingPipelineId === p.id;
        const editorHtml = isEditing
          ? `
            <div class="item-box" style="margin-bottom:12px">
              <div class="hint" style="margin-bottom:8px"><strong>Edit &amp; Rearrange Stages:</strong></div>
              <div class="stack-sm" id="stage-editor-${p.id}">
                ${p.stages
                  .map(
                    (st, i) => `
                  <div class="row-gap">
                    <span class="hint" style="min-width:54px">Stage ${i + 1}</span>
                    <input type="text" class="approval-edit-input stage-name-inp-${p.id}" data-old="${esc(st)}" value="${esc(st)}" />
                    <button type="button" class="btn btn-ghost btn-sm" onclick="shiftStage(${p.id}, ${i}, -1)" ${i === 0 ? 'disabled' : ''}>◀</button>
                    <button type="button" class="btn btn-ghost btn-sm" onclick="shiftStage(${p.id}, ${i}, 1)" ${i === p.stages.length - 1 ? 'disabled' : ''}>▶</button>
                    <button type="button" class="btn btn-danger btn-sm" onclick="removeStage(${p.id}, ${i})" ${p.stages.length <= 1 ? 'disabled' : ''}>✕</button>
                  </div>`
                  )
                  .join('')}
              </div>
              <div class="row-gap" style="margin-top:10px">
                <input type="text" id="new-stage-inp-${p.id}" class="approval-edit-input" placeholder="New stage name..." style="max-width:220px" />
                <button type="button" class="btn btn-ghost btn-sm" onclick="addStage(${p.id})">+ Add Stage</button>
                <button type="button" class="btn btn-primary btn-sm" style="margin-left:auto" onclick="savePipelineStages(${p.id})">Save Stages</button>
              </div>
            </div>`
          : '';
        return `
          <div class="card mt-16">
            <div class="card-head">
              <h3>${esc(p.name)}</h3>
              <div class="row-gap">
                <span class="chip">${p.stages.length} stages</span>
                <button class="btn btn-ghost btn-sm" onclick="togglePipelineEdit(${p.id})">${isEditing ? 'Done' : 'Edit Stages'}</button>
              </div>
            </div>
            ${editorHtml}
            <div class="kanban-wrap">${cols}</div>
          </div>`;
      })
      .join('');
  }

  document.getElementById('ghlContactsBody').innerHTML =
    s.ghl.contacts.length === 0
      ? `<tr><td colspan="5" class="muted">No contacts in ${esc(s.business.name)} yet.</td></tr>`
      : s.ghl.contacts
        .map(
          (c) => `
          <tr>
            <td><strong>${esc(c.name)}</strong></td>
            <td>${esc(c.email)}</td>
            <td><span class="badge badge-info">${esc(c.stage || 'New Lead')}</span></td>
            <td>${esc(c.source || '—')}</td>
            <td class="hint">${esc(c.notes || '—')}</td>
          </tr>`
        )
        .join('');

  // Emails & Calendar (hide fake sandbox controls when Live Gmail is connected; show connect prompt if not live)
  const emailInt = (s.integrations || []).find((i) => i.provider === 'email');
  const isLiveEmail = emailInt && emailInt.mode === 'live';
  const emailNotice = document.getElementById('emailConnectNotice');
  const inboxConnectLink = document.getElementById('inboxConnectGoogleLink');
  if (emailNotice) emailNotice.style.display = isLiveEmail ? 'none' : 'block';
  if (inboxConnectLink) inboxConnectLink.href = `/api/oauth/google/start?businessId=${encodeURIComponent(activeBusinessId)}`;

  const customEmailForm = document.getElementById('customEmailForm');
  const simLeadBtn = document.getElementById('simLeadEmailBtn');
  const simNewsBtn = document.getElementById('simNewsEmailBtn');
  if (customEmailForm) customEmailForm.style.display = isLiveEmail ? 'none' : 'flex';
  if (simLeadBtn) simLeadBtn.style.display = isLiveEmail ? 'none' : 'inline-block';
  if (simNewsBtn) simNewsBtn.style.display = isLiveEmail ? 'none' : 'inline-block';

  document.getElementById('emailsList').innerHTML =
    s.emails.length === 0
      ? `<div class="hint">No emails yet.</div>`
      : s.emails
        .map(
          (e) => `
          <div class="item-box">
            <div class="row-between">
              <strong>${esc(e.subject)}</strong>
              <span class="badge ${e.folder === 'sent' ? 'badge-ok' : e.folder === 'draft' ? 'badge-warn' : 'badge-info'}">${esc(e.folder.toUpperCase())}</span>
            </div>
            <div class="hint" style="margin-top:3px">${esc(e.from_email)} → ${esc(e.to_email)}</div>
            <div style="margin-top:6px;font-size:12.5px">${esc(e.body)}</div>
          </div>`
        )
        .join('');

  document.getElementById('meetingsList').innerHTML =
    s.meetings.length === 0
      ? `<div class="hint">No meetings booked yet.</div>`
      : s.meetings
        .map(
          (m) => `
          <div class="item-box">
            <div class="row-between">
              <strong>${esc(m.title)}</strong>
              <span class="badge badge-ok">Invite Sent</span>
            </div>
            <div class="hint" style="margin-top:4px">${esc(m.day_label)} at ${esc(m.time_label)} · ${m.duration_minutes} mins · ${esc(m.attendee_email)}</div>
          </div>`
        )
        .join('');

  renderAuditLogs();

  // Connected Apps & Settings (1-Click OAuth for non-technical users + Advanced manual fallback)
  document.getElementById('integrationsList').innerHTML = (s.integrations || [])
    .map((intg) => {
      const cfg = intg.config || {};
      const isLive = intg.mode === 'live';
      let oneClickHtml = '';
      let advancedFields = '';

      if (intg.provider === 'ghl') {
        oneClickHtml = `
          <a href="/api/oauth/crm/start?businessId=${encodeURIComponent(activeBusinessId)}" class="btn btn-primary btn-sm" style="text-decoration:none;display:inline-block;text-align:center">
            ${isLive && cfg.locationId ? 'Reconnect GoHighLevel' : '1-Click Connect GoHighLevel'}
          </a>`;
        advancedFields = `
          <input type="text" class="approval-edit-input" id="int-ghl-loc-${intg.id}" placeholder="GHL Location ID" value="${esc(cfg.locationId || '')}" />
          <input type="password" class="approval-edit-input" id="int-ghl-key-${intg.id}" placeholder="GHL Private Integration Token (pit-...)" value="${esc(cfg.apiKey || '')}" style="width:100%;padding:6px 9px;border:1px solid var(--border);border-radius:7px;font-size:12.5px" />`;
      } else if (intg.provider === 'email') {
        oneClickHtml = `
          <a href="/api/oauth/google/start?businessId=${encodeURIComponent(activeBusinessId)}" class="btn btn-primary btn-sm" style="text-decoration:none;display:inline-block;text-align:center">
            ${isLive && cfg.address ? `Connected: ${esc(cfg.address)} (Reconnect)` : '1-Click Connect with Google'}
          </a>`;
        advancedFields = `
          <input type="text" class="approval-edit-input" id="int-email-addr-${intg.id}" placeholder="Gmail Address (e.g. test@gmail.com)" value="${esc(cfg.address || '')}" />
          <input type="password" class="approval-edit-input" id="int-email-pass-${intg.id}" placeholder="Gmail 16-char App Password" value="${esc(cfg.appPassword || '')}" style="width:100%;padding:6px 9px;border:1px solid var(--border);border-radius:7px;font-size:12.5px" />`;
      } else {
        oneClickHtml = `<span class="hint">Auto-connected with Google · Timezone: <code>${esc(cfg.timezone || 'Asia/Manila')}</code></span>`;
      }

      return `
        <div class="item-box stack-sm">
          <div class="row-between">
            <strong>${esc(intg.label)}</strong>
            <span class="badge ${isLive ? 'badge-ok' : 'badge-info'}">${isLive ? 'LIVE' : 'SANDBOX'}</span>
          </div>
          <div class="row-between" style="flex-wrap:wrap;gap:8px">
            ${oneClickHtml}
            <span class="hint" id="int-status-${intg.id}">${isLive ? 'Using real account' : 'Using demo sandbox'}</span>
          </div>
          ${
            intg.provider !== 'calendar'
              ? `<details style="margin-top:4px">
                  <summary class="hint" style="cursor:pointer">Advanced: Manual API Key / App Password</summary>
                  <div class="stack-sm" style="margin-top:8px">
                    <select class="approval-edit-input" id="int-mode-${intg.id}">
                      <option value="sandbox" ${!isLive ? 'selected' : ''}>Sandbox</option>
                      <option value="live" ${isLive ? 'selected' : ''}>Live API</option>
                    </select>
                    ${advancedFields}
                    <button type="button" class="btn btn-ghost btn-sm" onclick="saveAndTestIntegration(${intg.id}, '${esc(intg.provider)}')">Save &amp; Test Manual Config</button>
                  </div>
                </details>`
              : ''
          }
        </div>`;
    })
    .join('');

  document.getElementById('businessSettingsInfo').innerHTML = `
    <div><strong>Business ID:</strong> <code>${esc(s.business.id)}</code></div>
    <div><strong>Industry:</strong> ${esc(s.business.industry)}</div>
    <div><strong>Lead Rules:</strong> ${esc(s.business.lead_rules)}</div>
    <div><strong>Brand Tone:</strong> ${esc(s.business.brand_tone)}</div>
  `;
}

function renderAuditLogs() {
  if (!currentState) return;
  const q = (document.getElementById('auditSearch').value || '').toLowerCase();
  const rows = currentState.auditLogs.filter((l) =>
    `${l.actor} ${l.action} ${l.status} ${l.details}`.toLowerCase().includes(q)
  );
  document.getElementById('auditTableBody').innerHTML =
    rows.length === 0
      ? `<tr><td colspan="5" class="muted">No matching audit logs.</td></tr>`
      : rows
        .map(
          (l) => `
          <tr>
            <td class="hint">${esc(new Date(l.created_at).toLocaleTimeString())}</td>
            <td><strong>${esc(l.actor)}</strong></td>
            <td><code>${esc(l.action)}</code></td>
            <td>${statusBadge(l.status === 'success' ? 'verified' : l.status)}</td>
            <td class="hint">${esc(l.details)}</td>
          </tr>`
        )
        .join('');
}

window.decideApproval = async (id, decision, actionType) => {
  let edits = null;
  if (decision === 'approve' && actionType === 'send_email') {
    const subjEl = document.getElementById(`app-subj-${id}`);
    const bodyEl = document.getElementById(`app-body-${id}`);
    if (subjEl && bodyEl) {
      edits = { subject: subjEl.value.trim(), body: bodyEl.value.trim() };
    }
  }
  const res = await fetch(`/api/approvals/${id}/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId, decision, edits })
  });
  const data = await res.json();
  if (data.state) {
    currentState = data.state;
    renderAll();
  }
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function showThinkingState(userText) {
  ['chatBox', 'drawerChatBox'].forEach((id) => {
    const el = document.getElementById(id);
    if (userText) {
      el.innerHTML += `<div class="chat-msg owner">${esc(userText)}</div>`;
    }
    el.innerHTML += `
      <div class="typing-bubble">
        <div class="typing-dots"><span></span><span></span><span></span></div>
        <span class="thinking-label">Nucleus is analyzing request...</span>
      </div>`;
    el.scrollTop = el.scrollHeight;
  });
}

async function runWithThinkingAnimation(apiPromise, userText) {
  isBusy = true;
  const traceBar = document.getElementById('agentTraceBar');
  showThinkingState(userText);

  const setTrace = (step1, step2, step3, bubbleText) => {
    traceBar.innerHTML = `
      <span class="trace-step active"><span class="trace-dot pulsing"></span> ${esc(step1)}</span>
      ${step2 ? `<span class="trace-arrow">→</span><span class="trace-step active">${esc(step2)}</span>` : ''}
      ${step3 ? `<span class="trace-arrow">→</span><span class="trace-step active">${esc(step3)}</span>` : ''}
    `;
    document.querySelectorAll('.thinking-label').forEach((el) => (el.textContent = bubbleText));
  };

  try {
    setTrace('Chief of Staff: Reading your message...', null, null, 'Chief of Staff is typing...');
    const data = await apiPromise;
    const res = data?.result || {};

    if (res.conversational || res.outOfScope || data?.error) {
      await sleep(900);
    } else {
      const lowerMsg = (userText || '').toLowerCase();
      const isPipelineOrContact = lowerMsg.includes('pipeline') || lowerMsg.includes('contact') || lowerMsg.includes('save');
      const isEmailOrMeeting = lowerMsg.includes('email') || lowerMsg.includes('schedule') || lowerMsg.includes('call') || lowerMsg.includes('meeting');

      const step2Label = isEmailOrMeeting
        ? 'Operations Agent: Checking Inbox / Calendar...'
        : isPipelineOrContact
        ? 'Sales Agent: Updating GHL CRM...'
        : 'Agent: Executing trained instructions...';

      setTrace('Nucleus: Routed request', step2Label, null, step2Label);
      await sleep(1800);
      setTrace('Nucleus: Routed request', 'Agent: Completed', 'Chief of Staff: Verifying proof...', 'Chief of Staff is verifying the result...');
      await sleep(1400);
    }

    if (data && data.state) {
      currentState = data.state;
      renderAll();
    } else if (data && data.error) {
      alert(`Error: ${data.error}`);
      await fetchState();
    }
    return data;
  } catch (err) {
    alert(`Request failed: ${err.message}`);
    await fetchState();
    return null;
  } finally {
    isBusy = false;
  }
}

async function sendChatMessage(message) {
  if (isBusy) return;
  const apiCall = fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId, message })
  }).then((r) => r.json());
  await runWithThinkingAnimation(apiCall, message);
}

// Navigation
document.querySelectorAll('.nav-link').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('.nav-link').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`view-${btn.dataset.view}`).classList.add('active');
  };
});

// Dropdown
const demoBtn = document.getElementById('demoMenuBtn');
const demoMenu = document.getElementById('demoMenu');
demoBtn.onclick = (e) => {
  e.stopPropagation();
  demoMenu.classList.toggle('open');
};
document.addEventListener('click', () => demoMenu.classList.remove('open'));

// Floating Drawer
const drawer = document.getElementById('drawerChat');
document.getElementById('fabChatBtn').onclick = () => drawer.classList.toggle('open');
document.getElementById('closeDrawerBtn').onclick = () => drawer.classList.remove('open');

// Forms
document.getElementById('voyageForm').onsubmit = async (e) => {
  e.preventDefault();
  if (isBusy) return;
  const task = document.getElementById('voyageTaskInput').value.trim();
  if (!task) return;
  document.getElementById('voyageTaskInput').value = '';
  const apiCall = fetch('/api/voyage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId, task, details: '' })
  }).then((r) => r.json());
  await runWithThinkingAnimation(apiCall, task);
};

document.getElementById('chatForm').onsubmit = async (e) => {
  e.preventDefault();
  const input = document.getElementById('chatInput');
  const msg = input.value.trim();
  if (!msg) return;
  input.value = '';
  await sendChatMessage(msg);
};

document.getElementById('drawerChatForm').onsubmit = async (e) => {
  e.preventDefault();
  const input = document.getElementById('drawerChatInput');
  const msg = input.value.trim();
  if (!msg) return;
  input.value = '';
  await sendChatMessage(msg);
};

document.getElementById('auditSearch').oninput = renderAuditLogs;

document.getElementById('simLeadEmailBtn').onclick = async () => {
  const res = await fetch('/api/demo/simulate-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId, type: 'lead' })
  });
  const data = await res.json();
  if (data.state) { currentState = data.state; renderAll(); }
};

document.getElementById('simNewsEmailBtn').onclick = async () => {
  const res = await fetch('/api/demo/simulate-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId, type: 'newsletter' })
  });
  const data = await res.json();
  if (data.state) { currentState = data.state; renderAll(); }
};

document.getElementById('resetDemoBtn').onclick = async () => {
  const res = await fetch('/api/demo/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId })
  });
  const data = await res.json();
  if (data.state) { currentState = data.state; renderAll(); }
};

document.getElementById('startOfDayBtn').onclick = async () => {
  if (isBusy) return;
  const res = await fetch('/api/chief-of-staff/start-of-day', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId })
  });
  const data = await res.json();
  if (data.state) {
    currentState = data.state;
    renderAll();
    if (data.result?.message) window.openReader('Start of Day Priorities', data.result.message);
  }
};

document.getElementById('eodReportBtn').onclick = async () => {
  if (isBusy) return;
  const res = await fetch('/api/chief-of-staff/eod-report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId })
  });
  const data = await res.json();
  if (data.state) {
    currentState = data.state;
    renderAll();
    if (data.result?.summary) window.openReader('Chief of Staff — EOD Report', data.result.summary);
  }
};

window.saveAgentTraining = async (agentId) => {
  const name = document.getElementById(`agent-name-${agentId}`).value.trim();
  const role = document.getElementById(`agent-role-${agentId}`).value.trim();
  const instructions = document.getElementById(`agent-inst-${agentId}`).value.trim();
  const checkedTools = Array.from(document.querySelectorAll(`.agent-tool-${agentId}:checked`)).map((el) => el.value);
  const allowedTools = checkedTools.length > 0 ? checkedTools.join(', ') : 'advisory_only';
  const res = await fetch(`/api/agents/${agentId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId, name, role, instructions, allowedTools })
  });
  const data = await res.json();
  if (data.state) {
    currentState = data.state;
    renderAll();
  }
};

window.deleteAgent = async (agentId, name) => {
  const res = await fetch(`/api/agents/${agentId}/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId })
  });
  const data = await res.json();
  if (!res.ok) {
    alert(data.error || 'Could not delete agent. Make sure you restarted npm start.');
    return;
  }
  if (data.state) {
    currentState = data.state;
    renderAll();
  }
};

window.toggleAgentStatus = async (agentId, status) => {
  const res = await fetch(`/api/agents/${agentId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId, status })
  });
  const data = await res.json();
  if (data.state) {
    currentState = data.state;
    renderAll();
  }
};

document.getElementById('addAgentForm').onsubmit = async (e) => {
  e.preventDefault();
  const name = document.getElementById('newAgentName').value.trim();
  const role = document.getElementById('newAgentRole').value.trim();
  const instructions = document.getElementById('newAgentInstructions').value.trim();
  const checkedTools = Array.from(document.querySelectorAll('.new-agent-tool:checked')).map((el) => el.value);
  const allowedTools = checkedTools.length > 0 ? checkedTools.join(', ') : 'advisory_only';
  if (!name || !instructions) return;
  const res = await fetch('/api/agents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId, name, role, instructions, allowedTools })
  });
  const data = await res.json();
  if (data.ok && data.state) {
    document.getElementById('newAgentName').value = '';
    document.getElementById('newAgentRole').value = '';
    document.getElementById('newAgentInstructions').value = '';
    document.querySelectorAll('.new-agent-tool:checked').forEach((el) => (el.checked = false));
    currentState = data.state;
    renderAll();
  }
};

window.openReader = (title, rawContent) => {
  document.getElementById('readerModalTitle').textContent = title;
  document.getElementById('readerModalBody').innerHTML = formatChatContent(rawContent);
  document.getElementById('readerModal').classList.add('open');
};

window.openChatReader = (idx) => {
  const m = currentState?.chat?.[idx];
  if (!m) return;
  window.openReader(`${m.role.toUpperCase()} Output`, m.content);
};

window.openTaskReader = (taskId) => {
  const t = (currentState?.tasks || []).find((x) => x.id === taskId);
  if (!t) return;
  window.openReader(t.title, t.result_summary || t.missing_question || '');
};

document.getElementById('closeReaderBtn').onclick = () => {
  document.getElementById('readerModal').classList.remove('open');
};
document.getElementById('readerModal').onclick = (e) => {
  if (e.target.id === 'readerModal') e.target.classList.remove('open');
};

document.getElementById('customEmailForm').onsubmit = async (e) => {
  e.preventDefault();
  const res = await fetch('/api/demo/simulate-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      businessId: activeBusinessId,
      custom: true,
      fromName: document.getElementById('custEmailName').value.trim(),
      fromEmail: document.getElementById('custEmailAddr').value.trim(),
      subject: document.getElementById('custEmailSubj').value.trim(),
      emailBody: document.getElementById('custEmailBody').value.trim()
    })
  });
  const data = await res.json();
  if (data.state) {
    document.getElementById('customEmailForm').reset();
    currentState = data.state;
    renderAll();
  }
};

window.saveAndTestIntegration = async (intId, provider) => {
  const mode = document.getElementById(`int-mode-${intId}`).value;
  let config = {};
  if (provider === 'ghl') {
    config = {
      locationId: document.getElementById(`int-ghl-loc-${intId}`).value.trim(),
      apiKey: document.getElementById(`int-ghl-key-${intId}`).value.trim()
    };
  } else if (provider === 'email') {
    config = {
      address: document.getElementById(`int-email-addr-${intId}`).value.trim(),
      appPassword: document.getElementById(`int-email-pass-${intId}`).value.trim()
    };
  } else {
    config = { timezone: 'Asia/Manila' };
  }

  const statusEl = document.getElementById(`int-status-${intId}`);
  statusEl.textContent = 'Saving & testing...';

  const saveRes = await fetch(`/api/integrations/${intId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId, mode, config })
  });
  const saveData = await saveRes.json();

  const testRes = await fetch(`/api/integrations/${intId}/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId })
  });
  const testData = await testRes.json();

  if (saveData.state) {
    currentState = saveData.state;
    renderAll();
  }
  const updatedStatus = document.getElementById(`int-status-${intId}`);
  if (updatedStatus) {
    updatedStatus.textContent = testRes.ok ? `✓ ${testData.message}` : `✕ ${testData.error || 'Connection failed'}`;
    updatedStatus.style.color = testRes.ok ? '#047857' : '#b91c1c';
  }
};

window.togglePipelineEdit = (pipelineId) => {
  editingPipelineId = editingPipelineId === pipelineId ? null : pipelineId;
  renderAll();
};

async function persistStages(pipelineId, stages, renameMap = {}) {
  const res = await fetch(`/api/tools/ghl/pipeline/${pipelineId}/stages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId, stages, renameMap })
  });
  const data = await res.json();
  if (data.state) {
    currentState = data.state;
    renderAll();
  }
}

window.shiftStage = async (pipelineId, idx, dir) => {
  const p = (currentState?.ghl?.pipelines || []).find((x) => x.id === pipelineId);
  if (!p) return;
  const stages = [...p.stages];
  const target = idx + dir;
  if (target < 0 || target >= stages.length) return;
  [stages[idx], stages[target]] = [stages[target], stages[idx]];
  await persistStages(pipelineId, stages);
};

window.removeStage = async (pipelineId, idx) => {
  const p = (currentState?.ghl?.pipelines || []).find((x) => x.id === pipelineId);
  if (!p || p.stages.length <= 1) return;
  const stages = p.stages.filter((_, i) => i !== idx);
  await persistStages(pipelineId, stages);
};

window.addStage = async (pipelineId) => {
  const inp = document.getElementById(`new-stage-inp-${pipelineId}`);
  const val = (inp?.value || '').trim();
  if (!val) return;
  const p = (currentState?.ghl?.pipelines || []).find((x) => x.id === pipelineId);
  if (!p) return;
  await persistStages(pipelineId, [...p.stages, val]);
};

window.savePipelineStages = async (pipelineId) => {
  const inputs = Array.from(document.querySelectorAll(`.stage-name-inp-${pipelineId}`));
  const stages = [];
  const renameMap = {};
  for (const el of inputs) {
    const newVal = el.value.trim();
    const oldVal = el.dataset.old;
    if (newVal) {
      stages.push(newVal);
      if (oldVal && oldVal !== newVal) renameMap[oldVal] = newVal;
    }
  }
  await persistStages(pipelineId, stages, renameMap);
  editingPipelineId = null;
  renderAll();
};

window.moveContactStage = async (contactId, stage) => {
  const res = await fetch(`/api/tools/ghl/contact/${contactId}/stage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId, stage })
  });
  const data = await res.json();
  if (data.state) {
    currentState = data.state;
    renderAll();
  }
};

window.dropContactStage = (event, stage) => {
  event.preventDefault();
  const contactId = Number(event.dataTransfer.getData('text/plain'));
  if (contactId) {
    window.moveContactStage(contactId, stage);
  }
};

window.switchCompany = (id) => {
  activeBusinessId = id;
  localStorage.setItem('nucleus_active_biz', activeBusinessId);
  fetchState();
};

document.getElementById('addBusinessForm').onsubmit = async (e) => {
  e.preventDefault();
  const name = document.getElementById('newBizName').value.trim();
  const industry = document.getElementById('newBizIndustry').value.trim();
  if (!name) return;
  const res = await fetch('/api/businesses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, industry })
  });
  const data = await res.json();
  if (data.ok) {
    document.getElementById('newBizName').value = '';
    document.getElementById('newBizIndustry').value = '';
    activeBusinessId = data.businessId;
    currentState = data.state;
    renderAll();
  }
};

// Demo Presets
document.getElementById('demoFlow1').onclick = () => {
  document.getElementById('voyageTaskInput').value = 'Set up a sales pipeline for the January campaign (Stages: New Lead, Contacted, Booked, Won, Lost)';
  document.getElementById('voyageForm').dispatchEvent(new Event('submit'));
};
document.getElementById('demoFlow2').onclick = () => sendChatMessage('Schedule a kickoff call with Maria on Friday.');
document.getElementById('demoFlow3Lead').onclick = async () => {
  await fetch('/api/demo/simulate-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId, type: 'lead' })
  });
  await sendChatMessage('Read the most recent email. If it is a lead, save it.');
};
document.getElementById('demoFlow3News').onclick = async () => {
  await fetch('/api/demo/simulate-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ businessId: activeBusinessId, type: 'newsletter' })
  });
  await sendChatMessage('Read the most recent email. If it is a lead, save it.');
};

fetchState();
