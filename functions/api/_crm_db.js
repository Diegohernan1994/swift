/**
 * Multi-tenant Cloudflare D1 data access layer for Swift Mini-CRM.
 * All tenant-scoped functions require a non-empty tenantId.
 */

import { generateToken, generateWebhookSecret, hashPassword, sanitizeEnum, sanitizeText } from './_crm_security.js';

import { normalize, validDate, validateFields } from './_crm_identity.js';

export const VALID_LEAD_STATUSES = ['new', 'contacted', 'qualified', 'proposal', 'won', 'lost'];
export const VALID_PRIORITIES = ['hot', 'warm', 'cold'];
export const VALID_SOURCES = ['contact_form', 'ai_chat', 'ai_audit', 'manual', 'webhook'];
export const VALID_TASK_STATUSES = ['open', 'done'];

function utcNowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function utcToday() {
  return new Date().toISOString().slice(0, 10);
}

function requireTenant(tenantId) {
  if (typeof tenantId !== 'string' || !tenantId.trim()) {
    throw new Error('tenantId is required for all tenant-scoped D1 operations.');
  }
  return tenantId.trim();
}

export const VALID_SHIFTS = ['morning', 'afternoon'];

const DEFAULT_SALES_REPS = [
  { key: 'rep_camila', name: 'Ethan Parker', email: 'ethan@swiftadsolutions.com', phone: '+1 (818) 555-0101', shift: 'morning', shift_start: 8, shift_end: 14 },
  { key: 'rep_lucas', name: 'Noah Brooks', email: 'noah@swiftadsolutions.com', phone: '+1 (818) 555-0102', shift: 'morning', shift_start: 8, shift_end: 14 },
  { key: 'rep_valentina', name: 'Liam Carter', email: 'liam@swiftadsolutions.com', phone: '+1 (818) 555-0103', shift: 'afternoon', shift_start: 14, shift_end: 21 },
  { key: 'rep_mateo', name: 'Mason Hayes', email: 'mason@swiftadsolutions.com', phone: '+1 (818) 555-0104', shift: 'afternoon', shift_start: 14, shift_end: 21 },
];

export function getCaliforniaHour(isoString) {
  try {
    const dt = isoString ? new Date(isoString) : new Date();
    const d = Number.isNaN(dt.getTime()) ? new Date() : dt;
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      hour12: false,
    }).formatToParts(d);
    const h = Number(parts.find((p) => p.type === 'hour')?.value ?? '12');
    return h === 24 ? 0 : h;
  } catch {
    return new Date().getUTCHours();
  }
}

export async function ensureSalesTables(db, tenantId) {
  const tid = requireTenant(tenantId);
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS sales_reps (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        email TEXT NOT NULL DEFAULT '',
        phone TEXT NOT NULL DEFAULT '',
        shift TEXT NOT NULL CHECK(shift IN ('morning', 'afternoon')),
        shift_start INTEGER NOT NULL DEFAULT 8,
        shift_end INTEGER NOT NULL DEFAULT 14,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      )`
    ),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_sales_reps_tenant ON sales_reps(tenant_id, shift)'),
    db.prepare(
      `CREATE TABLE IF NOT EXISTS lead_call_clicks (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
        rep_id TEXT NOT NULL DEFAULT '',
        rep_name TEXT NOT NULL DEFAULT '',
        rep_phone TEXT NOT NULL DEFAULT '',
        lead_phone TEXT NOT NULL DEFAULT '',
        clicked_by TEXT NOT NULL DEFAULT '',
        clicked_at TEXT NOT NULL
      )`
    ),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_call_clicks_lead ON lead_call_clicks(tenant_id, lead_id, clicked_at DESC)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_call_clicks_time ON lead_call_clicks(tenant_id, clicked_at DESC)'),
  ]);

  const countRow = await db.prepare('SELECT COUNT(*) AS c FROM sales_reps WHERE tenant_id = ?').bind(tid).first();
  if (Number(countRow?.c || 0) === 0) {
    const now = utcNowIso();
    await db.batch(
      DEFAULT_SALES_REPS.map((r) =>
        db
          .prepare(
            `INSERT OR IGNORE INTO sales_reps (id, tenant_id, name, email, phone, shift, shift_start, shift_end, active, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
          )
          .bind(`${tid}_${r.key}`, tid, r.name, r.email, r.phone, r.shift, r.shift_start, r.shift_end, now)
      )
    );
  }
}

// assigned_to is stored by name. Never rewrite names on a read or guess an owner.
async function checkRep(db, tid, patch, existing = {}) {
  const error = validateFields(patch, true);
  if (error) throw new Error(error);
  if ('shift' in patch && !VALID_SHIFTS.includes(patch.shift)) throw new Error('Invalid shift.');
  if ('active' in patch && ![true, false, 0, 1].includes(patch.active)) throw new Error('Invalid active flag.');
  const morning = (patch.shift ?? existing.shift ?? 'morning') === 'morning';
  const reset = patch.shift && patch.shift !== existing.shift;
  const start = Number(patch.shift_start ?? (!reset ? existing.shift_start : null) ?? (morning ? 8 : 14));
  const end = Number(patch.shift_end ?? (!reset ? existing.shift_end : null) ?? (morning ? 14 : 21));
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 24 || start >= end) {
    throw new Error('Invalid shift hours.');
  }
  if (!('name' in patch || 'email' in patch)) return;
  const { results } = await db.prepare('SELECT name, email FROM sales_reps WHERE tenant_id = ? AND id <> ?')
    .bind(tid, existing.id || '').all();
  if (results.some(r => (patch.name && normalize(r.name) === normalize(patch.name)) ||
    (patch.email && normalize(r.email) === normalize(patch.email)) ||
    (patch.name && existing.name && normalize(r.name) === normalize(existing.name)))) {
    throw new Error('Duplicate sales rep name or email.');
  }
}

export async function resolveOwner(db, tenantId, name, expectedId) {
  const tid = requireTenant(tenantId);
  const reps = (await listSalesReps(db, tid)).filter(r => normalize(r.name) === normalize(name));
  return reps.length === 1 && reps[0].active && (!expectedId || reps[0].id === expectedId) ? reps[0] : null;
}

export async function createSalesRep(db, tenantId, data) {
  const tid = requireTenant(tenantId);
  await ensureSalesTables(db, tid);
  await checkRep(db, tid, data);
  const name = sanitizeText(data.name || '', 120);
  if (!name) throw new Error('Sales rep name is required.');
  const email = sanitizeText(data.email || '', 254).toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('A valid sales rep email is required for lead assignment alerts.');
  }
  const shift = sanitizeEnum(String(data.shift || 'morning').toLowerCase(), VALID_SHIFTS, 'morning');
  const shiftStart = Number.isFinite(Number(data.shift_start))
    ? Math.max(0, Math.min(23, Math.trunc(Number(data.shift_start))))
    : shift === 'morning' ? 8 : 14;
  const shiftEnd = Number.isFinite(Number(data.shift_end))
    ? Math.max(1, Math.min(24, Math.trunc(Number(data.shift_end))))
    : shift === 'morning' ? 14 : 21;
  const id = `${tid}_rep_${generateToken(8)}`;
  const now = utcNowIso();
  const phone = sanitizeText(data.phone || '', 40);
  const active = data.active === false || data.active === 0 ? 0 : 1;
  await db
    .prepare(
      `INSERT INTO sales_reps (id, tenant_id, name, email, phone, shift, shift_start, shift_end, active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, tid, name, email, phone, shift, shiftStart, shiftEnd, active, now)
    .run();
  const reps = await listSalesReps(db, tid);
  return reps.find((r) => r.id === id) || null;
}

export async function listSalesReps(db, tenantId) {
  const tid = requireTenant(tenantId);
  await ensureSalesTables(db, tid);
  const nowHour = getCaliforniaHour();
  const [{ results: reps }, { results: assignedRows }, { results: clickRows }] = await Promise.all([
    db
      .prepare('SELECT * FROM sales_reps WHERE tenant_id = ? ORDER BY shift DESC, shift_start ASC, name ASC')
      .bind(tid)
      .all(),
    db
      .prepare("SELECT assigned_to, COUNT(*) AS c FROM leads WHERE tenant_id = ? AND assigned_to != '' GROUP BY assigned_to")
      .bind(tid)
      .all(),
    db
      .prepare(
        `SELECT rep_id, rep_name, COUNT(*) AS clicks, COUNT(DISTINCT lead_id) AS leads_called, MAX(clicked_at) AS last_click_at
         FROM lead_call_clicks WHERE tenant_id = ? GROUP BY rep_id, rep_name`
      )
      .bind(tid)
      .all(),
  ]);

  const assignedMap = Object.fromEntries((assignedRows || []).map((r) => [r.assigned_to, Number(r.c || 0)]));
  const clickById = {};
  const clickByName = {};
  for (const c of clickRows || []) {
    if (c.rep_id) clickById[c.rep_id] = c;
    if (!c.rep_id && c.rep_name) clickByName[c.rep_name] = c;
  }

  return (reps || []).map((rep) => {
    const c = clickById[rep.id] || clickByName[rep.name] || {};
    const onShift = Boolean(rep.active) && nowHour >= Number(rep.shift_start) && nowHour < Number(rep.shift_end);
    return {
      ...rep,
      active: Boolean(rep.active),
      on_shift_now: onShift,
      assigned_leads: assignedMap[rep.name] || 0,
      call_clicks: Number(c.clicks || 0),
      leads_called: Number(c.leads_called || 0),
      last_click_at: c.last_click_at || '',
    };
  });
}

export async function updateSalesRep(db, tenantId, repId, patch) {
  const tid = requireTenant(tenantId);
  await ensureSalesTables(db, tid);
  const existing = await db.prepare('SELECT * FROM sales_reps WHERE id = ? AND tenant_id = ?').bind(repId, tid).first();
  if (!existing) return null;
  const updates = [];
  const params = [];
  await checkRep(db, tid, patch, existing);
  let renamedFrom = '';
  let renamedTo = '';
  if ('name' in patch) {
    const n = sanitizeText(patch.name, 120);
    if (n && n !== existing.name) {
      updates.push('name = ?');
      params.push(n);
      renamedFrom = existing.name;
      renamedTo = n;
    }
  }
  if ('phone' in patch) {
    updates.push('phone = ?');
    params.push(sanitizeText(patch.phone, 40));
  }
  if ('email' in patch) {
    const cleanEmail = sanitizeText(patch.email || '', 254).toLowerCase();
    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw new Error('A valid sales rep email is required for lead assignment alerts.');
    }
    updates.push('email = ?');
    params.push(cleanEmail);
  }
  if ('shift' in patch && patch.shift !== existing.shift) {
    const sh = sanitizeEnum(patch.shift, VALID_SHIFTS, existing.shift);
    updates.push('shift = ?');
    params.push(sh);
    if (!('shift_start' in patch)) { updates.push('shift_start = ?'); params.push(sh === 'morning' ? 8 : 14); }
    if (!('shift_end' in patch)) { updates.push('shift_end = ?'); params.push(sh === 'morning' ? 14 : 21); }
  }
  if ('shift_start' in patch) {
    updates.push('shift_start = ?');
    params.push(Math.max(0, Math.min(23, Math.trunc(Number(patch.shift_start) || 0))));
  }
  if ('shift_end' in patch) {
    updates.push('shift_end = ?');
    params.push(Math.max(1, Math.min(24, Math.trunc(Number(patch.shift_end) || 24))));
  }
  if ('active' in patch) {
    updates.push('active = ?');
    params.push(patch.active ? 1 : 0);
  }
  if (!updates.length) return existing;
  params.push(repId, tid);
  const statements = [db.prepare(`UPDATE sales_reps SET ${updates.join(', ')} WHERE id = ? AND tenant_id = ?`).bind(...params)];
  if (renamedFrom && renamedTo) {
    statements.push(
      db.prepare('UPDATE leads SET assigned_to = ? WHERE tenant_id = ? AND assigned_to = ?').bind(renamedTo, tid, renamedFrom),
      db.prepare('UPDATE lead_call_clicks SET rep_name = ? WHERE tenant_id = ? AND rep_id = ?').bind(renamedTo, tid, repId),
    );
  }
  await db.batch(statements);
  const reps = await listSalesReps(db, tid);
  return reps.find((r) => r.id === repId) || null;
}

async function pickRepForTime(db, tenantId, isoTimestamp) {
  const reps = await listSalesReps(db, tenantId);
  const names = new Map();
  for (const r of reps) {
    const key = normalize(r.name);
    names.set(key, (names.get(key) || 0) + 1);
  }
  const active = reps.filter(r => r.active && names.get(normalize(r.name)) === 1);
  if (!active.length) return null;
  const hour = getCaliforniaHour(isoTimestamp);
  let pool = active.filter((r) => hour >= Number(r.shift_start) && hour < Number(r.shift_end));
  if (!pool.length) {
    // Use the next actual shift, including custom schedules and the next day.
    const wait = r => (Number(r.shift_start) - hour + 24) % 24;
    const next = Math.min(...active.map(wait));
    pool = active.filter(r => wait(r) === next);
  }
  // Round-robin by fewest assigned leads
  pool.sort((a, b) => a.assigned_leads - b.assigned_leads || a.name.localeCompare(b.name));
  return pool[0] || null;
}

export async function recordCallClick(db, tenantId, leadId, clickedBy = '') {
  const tid = requireTenant(tenantId);
  await ensureSalesTables(db, tid);
  const lead = await db.prepare('SELECT id, phone, assigned_to, first_contacted_at FROM leads WHERE id = ? AND tenant_id = ?').bind(leadId, tid).first();
  if (!lead) return null;
  const reps = await listSalesReps(db, tid);
  const owners = reps.filter(r => r.name === lead.assigned_to);
  const rep = owners.length === 1 ? owners[0] : null;
  const id = generateToken(10);
  const now = utcNowIso();
  await db
    .prepare(
      `INSERT INTO lead_call_clicks (id, tenant_id, lead_id, rep_id, rep_name, rep_phone, lead_phone, clicked_by, clicked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      tid,
      leadId,
      rep?.id || '',
      rep?.name || lead.assigned_to || '',
      rep?.phone || '',
      lead.phone || '',
      sanitizeText(clickedBy || rep?.name || '', 120),
      now
    )
    .run();

  if (!lead.first_contacted_at) {
    await db
      .prepare('UPDATE leads SET first_contacted_at = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
      .bind(now, now, leadId, tid)
      .run();
  }

  const countRow = await db
    .prepare('SELECT COUNT(*) AS c FROM lead_call_clicks WHERE tenant_id = ? AND lead_id = ?')
    .bind(tid, leadId)
    .first();
  return {
    id,
    lead_id: leadId,
    rep_id: rep?.id || '',
    rep_name: rep?.name || lead.assigned_to || '',
    rep_phone: rep?.phone || '',
    lead_phone: lead.phone || '',
    clicked_by: sanitizeText(clickedBy || rep?.name || '', 120),
    clicked_at: now,
    call_clicks: Number(countRow?.c || 0),
  };
}

export async function listRecentCallClicks(db, tenantId, limit = 50) {
  const tid = requireTenant(tenantId);
  await ensureSalesTables(db, tid);
  const { results } = await db
    .prepare(
      `SELECT c.id, c.lead_id, c.rep_id, c.rep_name, c.rep_phone, c.lead_phone, c.clicked_by, c.clicked_at,
              COALESCE(l.name, '') AS lead_name
       FROM lead_call_clicks c
       LEFT JOIN leads l ON l.id = c.lead_id AND l.tenant_id = c.tenant_id
       WHERE c.tenant_id = ?
       ORDER BY c.clicked_at DESC
       LIMIT ?`
    )
    .bind(tid, Math.max(1, Math.min(limit, 200)))
    .all();
  return results || [];
}

export async function ensureDefaultTenant(db, tenantId = 'swift-main') {
  const existing = await db.prepare('SELECT * FROM tenants WHERE id = ?').bind(tenantId).first();
  if (existing) return existing;
  const now = utcNowIso();
  const wh = generateWebhookSecret();
  const an = generateWebhookSecret();
  await db
    .prepare(
      'INSERT OR IGNORE INTO tenants (id, name, domain, webhook_secret, analytics_secret, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .bind(tenantId, 'Swift Ad Solutions', 'swiftadsolutions.com', wh, an, now)
    .run();
  return db.prepare('SELECT * FROM tenants WHERE id = ?').bind(tenantId).first();
}

export async function countUsers(db) {
  const row = await db.prepare('SELECT COUNT(*) AS c FROM users').first();
  return Number(row?.c || 0);
}

export async function createUser(db, tenantId, username, password, role = 'superadmin', fullName = '') {
  const tid = requireTenant(tenantId);
  const uname = sanitizeText(username, 80).toLowerCase();
  if (!uname) throw new Error('Username is required.');
  const pwHash = await hashPassword(password);
  const id = generateToken(12);
  const now = utcNowIso();
  await db
    .prepare(
      'INSERT INTO users (id, tenant_id, username, full_name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .bind(id, tid, uname, sanitizeText(fullName || uname, 120), role, pwHash, now)
    .run();
  return { id, tenant_id: tid, username: uname, full_name: fullName || uname, role };
}

export async function getUserByUsername(db, username) {
  const uname = String(username || '').trim().toLowerCase();
  if (!uname) return null;
  return db.prepare('SELECT * FROM users WHERE username = ?').bind(uname).first();
}

export async function createSession(db, userId, tenantId, ttlSeconds = 86400) {
  const tid = requireTenant(tenantId);
  const token = generateToken(32);
  const csrf = generateToken(24);
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  await db
    .prepare(
      'INSERT INTO sessions (token, user_id, tenant_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .bind(token, userId, tid, csrf, expires, utcNowIso())
    .run();
  return { token, csrf_token: csrf, expires_at: expires };
}

export async function getSession(db, token) {
  if (!token) return null;
  const now = Math.floor(Date.now() / 1000);
  return db
    .prepare(
      `SELECT s.token, s.user_id, s.tenant_id, s.csrf_token, s.expires_at,
              u.username, u.full_name, u.role
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ? AND s.expires_at > ?`
    )
    .bind(token, now)
    .first();
}

export async function deleteSession(db, token) {
  if (!token) return;
  await db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
}

export async function getTenant(db, tenantId) {
  const tid = requireTenant(tenantId);
  return db.prepare('SELECT * FROM tenants WHERE id = ?').bind(tid).first();
}

export async function rotateWebhookSecret(db, tenantId, kind = 'leads') {
  const tid = requireTenant(tenantId);
  const secret = generateWebhookSecret();
  const sql =
    kind === 'analytics'
      ? 'UPDATE tenants SET analytics_secret = ? WHERE id = ?'
      : 'UPDATE tenants SET webhook_secret = ? WHERE id = ?';
  await db.prepare(sql).bind(secret, tid).run();
  return secret;
}

export async function registerWebhookEventAtomic(db, tenantId, eventId, endpointType, sourceIp = '', summary = '') {
  const tid = requireTenant(tenantId);
  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO webhook_events
       (tenant_id, event_id, endpoint_type, status_code, source_ip, summary, received_at)
       VALUES (?, ?, ?, 200, ?, ?, ?)`
    )
    .bind(
      tid,
      sanitizeText(eventId, 128),
      sanitizeText(endpointType, 40),
      sanitizeText(sourceIp, 64),
      sanitizeText(summary, 240),
      utcNowIso()
    )
    .run();
  return Number(res?.meta?.changes || 0) > 0;
}

export async function listWebhookEvents(db, tenantId, limit = 30) {
  const tid = requireTenant(tenantId);
  const { results } = await db
    .prepare(
      `SELECT event_id, endpoint_type, status_code, source_ip, summary, received_at
       FROM webhook_events WHERE tenant_id = ? ORDER BY received_at DESC LIMIT ?`
    )
    .bind(tid, Math.max(1, Math.min(limit, 200)))
    .all();
  return results || [];
}

// Keep existing D1 records usable without a destructive data migration.
function sourceKey(value) {
  return value === 'ai_concierge' ? 'ai_chat' : value;
}

const OVERDUE_MS = 60 * 60 * 1000;
const SOURCE_SCORES = {
  ai_audit: 25,
  ai_chat: 20,
  contact_form: 15,
  webhook: 10,
  manual: 8,
};

export function computeLeadScore(row) {
  let score = 0;
  const reasons = [];
  const has = (v) => typeof v === 'string' && v.trim().length > 0;
  if (has(row.email)) {
    score += 15;
    reasons.push('email');
  }
  if (has(row.phone)) {
    score += 25;
    reasons.push('phone');
  }
  if (has(row.company)) {
    score += 10;
    reasons.push('company');
  }
  if (has(row.city)) {
    score += 5;
    reasons.push('city');
  }
  if (has(row.website)) {
    score += 10;
    reasons.push('website');
  }
  const src = sourceKey(row.source || 'contact_form');
  const srcPts = SOURCE_SCORES[src] || 8;
  score += srcPts;
  reasons.push(`src_${src}`);
  const msgLen = (row.message || '').trim().length;
  const sumLen = (row.ai_summary || '').trim().length;
  if (msgLen >= 30 || sumLen >= 30) {
    score += 15;
    reasons.push('details');
  }
  if (has(row.utm_source) || has(row.utm_campaign)) {
    score += 5;
    reasons.push('utm');
  }
  if (Number(row.deal_value || 0) > 0) {
    score += 5;
    reasons.push('value');
  }
  score = Math.max(0, Math.min(100, score));
  const grade = score >= 70 ? 'hot' : score >= 45 ? 'warm' : 'cold';
  return { score, grade, reasons };
}

function isLeadOverdue(row) {
  if (!row || row.status !== 'new' || row.first_contacted_at) return false;
  const createdMs = Date.parse(row.created_at || '');
  if (!Number.isFinite(createdMs)) return false;
  return Date.now() - createdMs >= OVERDUE_MS;
}

export function enrichLead(row) {
  if (!row) return row;
  const src = sourceKey(row.source);
  const scored = computeLeadScore({ ...row, source: src });
  return {
    ...row,
    source: src,
    lead_score: scored.score,
    score_grade: scored.grade,
    score_reasons: scored.reasons,
    is_overdue: isLeadOverdue(row),
  };
}

export async function createLead(db, tenantId, data) {
  const tid = requireTenant(tenantId);
  const id = generateToken(10);
  const now = utcNowIso();
  const source = sanitizeEnum(sourceKey(data.source) || 'contact_form', VALID_SOURCES, 'webhook');
  const status = sanitizeEnum(data.status || 'new', VALID_LEAD_STATUSES, 'new');
  const dealVal = Math.max(0, Math.min(Number(data.deal_value || 0) || 0, 10_000_000));
  const scored = computeLeadScore({
    email: data.email || '',
    phone: data.phone || '',
    company: data.company || '',
    city: data.city || '',
    website: data.website || '',
    source,
    message: data.message || '',
    ai_summary: data.ai_summary || '',
    utm_source: data.utm_source || '',
    utm_campaign: data.utm_campaign || '',
    deal_value: dealVal,
  });
  const priority = sanitizeEnum(data.priority || scored.grade, VALID_PRIORITIES, scored.grade);
  const baseQual =
    typeof data.ai_qualification === 'object' && data.ai_qualification !== null
      ? { ...data.ai_qualification, score: scored.score, grade: scored.grade, reasons: scored.reasons }
      : { score: scored.score, grade: scored.grade, reasons: scored.reasons };
  const qualJson = JSON.stringify(baseQual).slice(0, 4000);

  const assignedToInput = sanitizeText(data.assigned_to || '', 120);
  const autoRep = assignedToInput ? null : await pickRepForTime(db, tid, data.submission_date_iso || data.submission_date_time || now);
  const assignedTo = assignedToInput || autoRep?.name || '';

  await db
    .prepare(
      `INSERT INTO leads (
        id, tenant_id, name, email, phone, company, message, interest,
        source, status, priority, deal_value, assigned_to, city, website,
        ai_summary, ai_qualification_json, page_url, page_title,
        utm_source, utm_medium, utm_campaign, utm_content, utm_term,
        client_ip, user_agent, submission_date_time, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      tid,
      sanitizeText(data.name || data.full_name || 'Unknown Lead', 140),
      sanitizeText(data.email || '', 254),
      sanitizeText(data.phone || '', 40),
      sanitizeText(data.company || '', 160),
      sanitizeText(data.message || '', 4000),
      sanitizeText(data.Interest || data.interest || 'Discovery Call', 160),
      source,
      status,
      priority,
      dealVal,
      assignedTo,
      sanitizeText(data.city || '', 120),
      sanitizeText(data.website || '', 240),
      sanitizeText(data.ai_summary || '', 2000),
      qualJson,
      sanitizeText(data.Url || data.page_url || data.url || '', 500),
      sanitizeText(data.Title || data.page_title || data.title || '', 240),
      sanitizeText(data.utm_source || '', 120),
      sanitizeText(data.utm_medium || '', 120),
      sanitizeText(data.utm_campaign || '', 160),
      sanitizeText(data.utm_content || '', 160),
      sanitizeText(data.utm_term || '', 160),
      sanitizeText(data.client_ip || '', 64),
      sanitizeText(data.user_agent || '', 300),
      sanitizeText(data.submission_date_time || now, 80),
      now,
      now
    )
    .run();

  return getLead(db, tid, id);
}

function leadQuery(tenantId, filters) {
  const tid = requireTenant(tenantId);
  const where = ['tenant_id = ?'];
  const params = [tid];
  if (filters.status && VALID_LEAD_STATUSES.includes(filters.status)) {
    where.push('status = ?');
    params.push(filters.status);
  }
  const source = sourceKey(filters.source);
  if (source === 'ai_chat') {
    where.push("source IN ('ai_concierge', 'ai_chat')");
  } else if (VALID_SOURCES.includes(source)) {
    where.push('source = ?');
    params.push(source);
  }
  if (filters.priority && VALID_PRIORITIES.includes(filters.priority)) {
    where.push('priority = ?');
    params.push(filters.priority);
  }
  if (filters.identity) {
    const identity = filters.identity.trim();
    where.push(`(id = ? OR instr(lower(name), lower(?)) > 0 OR instr(lower(company), lower(?)) > 0
      OR lower(email) = lower(?) OR phone = ?)`);
    params.push(identity, identity, identity, identity, identity);
  }
  if (filters.search && filters.search.trim()) {
    const like = `%${filters.search.trim()}%`;
    where.push(
      '(name LIKE ? OR email LIKE ? OR phone LIKE ? OR company LIKE ? OR interest LIKE ? OR message LIKE ? OR utm_campaign LIKE ?)'
    );
    params.push(like, like, like, like, like, like, like);
  }
  return { condition: where.join(' AND '), params };
}

export async function countLeads(db, tenantId, filters = {}) {
  const { condition, params } = leadQuery(tenantId, filters);
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM leads WHERE ${condition}`).bind(...params).first();
  return row.n;
}

export async function listLeads(db, tenantId, filters = {}) {
  const tid = requireTenant(tenantId);
  await ensureSalesTables(db, tid);
  const { condition, params } = leadQuery(tenantId, filters);
  const limit = Math.min(1000, Math.max(1, Math.trunc(Number(filters.limit) || 200)));
  const offset = Math.max(0, Math.trunc(Number(filters.offset) || 0));
  const columns = filters.compact
    ? 'id, name, email, phone, company, city, website, message, ai_summary, utm_source, utm_campaign, source, interest, status, priority, deal_value, assigned_to, first_contacted_at, created_at'
    : '*';
  const [{ results }, { results: clickRows }] = await Promise.all([
    db.prepare(
      `SELECT ${columns} FROM leads WHERE ${condition} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`
    ).bind(...params, limit, offset).all(),
    db.prepare(
      'SELECT lead_id, COUNT(*) AS clicks, MAX(clicked_at) AS last_click_at FROM lead_call_clicks WHERE tenant_id = ? GROUP BY lead_id'
    ).bind(tid).all(),
  ]);
  const clickMap = Object.fromEntries((clickRows || []).map((c) => [c.lead_id, { clicks: Number(c.clicks || 0), last_click_at: c.last_click_at || '' }]));
  return results.map((row) => ({
    ...enrichLead(row),
    call_clicks: clickMap[row.id]?.clicks || 0,
    last_call_click_at: clickMap[row.id]?.last_click_at || '',
  }));
}

// The rowid cursor keeps new inserts from shifting subsequent batches.
export async function* exportLeadBatches(db, tenantId, filters, view = 'export') {
  const columns = view === 'identity' ? 'id, name, email, phone, company, created_at' :
    view === 'metrics' ? 'id, name, status, priority, source, assigned_to, deal_value, created_at, first_contacted_at' :
    view === 'score' ? 'id, name, email, phone, company, city, website, message, ai_summary, utm_source, utm_campaign, source, status, priority, deal_value, assigned_to, first_contacted_at, created_at' : '*';
  const { condition, params } = leadQuery(tenantId, filters);
  let cursor;
  const batchSize = 250;
  while (true) {
    const query = db.prepare(`SELECT rowid AS cursor_id, ${columns} FROM leads WHERE ${condition}
      ${cursor ? 'AND (created_at, rowid) < (?, ?)' : ''}
      ORDER BY created_at DESC, rowid DESC LIMIT ?`);
    const { results } = await query.bind(...params, ...(cursor || []), batchSize).all();
    if (!results.length) return;
    const last = results.at(-1);
    cursor = [last.created_at, last.cursor_id];
    yield results.map(({ cursor_id, ...row }) => ({ ...row, source: sourceKey(row.source) }));
    if (results.length < batchSize) return;
  }
}

export async function getLead(db, tenantId, leadId) {
  const tid = requireTenant(tenantId);
  await ensureSalesTables(db, tid);
  const lead = await db.prepare('SELECT * FROM leads WHERE id = ? AND tenant_id = ?').bind(leadId, tid).first();
  if (!lead) return null;
  lead.source = sourceKey(lead.source);
  const [{ results: notes }, { results: tasks }, { results: callClicks }, reps] = await Promise.all([
    db
      .prepare(
        `SELECT n.id, n.author, n.body, n.created_at
         FROM lead_notes n JOIN leads l ON l.id = n.lead_id
         WHERE n.lead_id = ? AND l.tenant_id = ?
         ORDER BY n.created_at DESC`
      )
      .bind(leadId, tid)
      .all(),
    db
      .prepare(
        `SELECT id, title, due_date, status, assignee, created_at
         FROM tasks WHERE lead_id = ? AND tenant_id = ? ORDER BY created_at DESC`
      )
      .bind(leadId, tid)
      .all(),
    db
      .prepare(
        `SELECT id, rep_id, rep_name, rep_phone, lead_phone, clicked_by, clicked_at, COUNT(*) OVER () AS total_clicks
         FROM lead_call_clicks WHERE tenant_id = ? AND lead_id = ? ORDER BY clicked_at DESC LIMIT 50`
      )
      .bind(tid, leadId)
      .all(),
    listSalesReps(db, tid),
  ]);
  const owners = reps.filter(r => r.name === lead.assigned_to);
  const assignedRep = owners.length === 1 ? owners[0] : null;
  const enriched = enrichLead(lead);
  return {
    ...enriched,
    notes: notes || [],
    tasks: tasks || [],
    call_clicks: Number(callClicks?.[0]?.total_clicks || 0),
    call_click_log: callClicks || [],
    assigned_rep: assignedRep ? { id: assignedRep.id, name: assignedRep.name, phone: assignedRep.phone, shift: assignedRep.shift } : null,
  };
}

export async function updateLead(db, tenantId, leadId, patch) {
  const tid = requireTenant(tenantId);
  const existing = await getLead(db, tid, leadId);
  if (!existing) return null;

  const updates = [];
  const params = [];
  if ('status' in patch) {
    const ns = sanitizeEnum(patch.status, VALID_LEAD_STATUSES, existing.status);
    updates.push('status = ?');
    params.push(ns);
    if (ns !== 'new' && !existing.first_contacted_at) {
      updates.push('first_contacted_at = ?');
      params.push(utcNowIso());
    }
  }
  if ('priority' in patch) {
    updates.push('priority = ?');
    params.push(sanitizeEnum(patch.priority, VALID_PRIORITIES, existing.priority));
  }
  if ('deal_value' in patch) {
    const v = Math.max(0, Math.min(Number(patch.deal_value || 0) || 0, 10_000_000));
    updates.push('deal_value = ?');
    params.push(v);
  }
  for (const [f, max] of [
    ['name', 140],
    ['email', 254],
    ['phone', 40],
    ['company', 160],
    ['interest', 160],
    ['assigned_to', 120],
    ['city', 120],
    ['website', 240],
  ]) {
    if (f in patch) {
      updates.push(`${f} = ?`);
      params.push(sanitizeText(patch[f], max));
    }
  }
  if (!updates.length) return existing;
  updates.push('updated_at = ?');
  params.push(utcNowIso(), leadId, tid);
  await db.prepare(`UPDATE leads SET ${updates.join(', ')} WHERE id = ? AND tenant_id = ?`).bind(...params).run();
  return getLead(db, tid, leadId);
}

export async function deleteLead(db, tenantId, leadId) {
  const tid = requireTenant(tenantId);
  const res = await db.prepare('DELETE FROM leads WHERE id = ? AND tenant_id = ?').bind(leadId, tid).run();
  return Number(res?.meta?.changes || 0) > 0;
}

export async function addLeadNote(db, tenantId, leadId, author, body) {
  const tid = requireTenant(tenantId);
  const cleanBody = sanitizeText(body, 2000);
  if (!cleanBody) throw new Error('Note body is required.');
  const owner = await db.prepare('SELECT id FROM leads WHERE id = ? AND tenant_id = ?').bind(leadId, tid).first();
  if (!owner) return null;
  const id = generateToken(10);
  const now = utcNowIso();
  await db
    .prepare('INSERT INTO lead_notes (id, lead_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, leadId, sanitizeText(author, 80), cleanBody, now)
    .run();
  await db.prepare('UPDATE leads SET updated_at = ? WHERE id = ? AND tenant_id = ?').bind(now, leadId, tid).run();
  return { id, lead_id: leadId, author, body: cleanBody, created_at: now };
}

export async function listTasks(db, tenantId) {
  const tid = requireTenant(tenantId);
  const { results } = await db
    .prepare(
      `SELECT t.id, t.lead_id, t.title, t.due_date, t.status, t.assignee, t.created_at,
              COALESCE(l.name, '') AS lead_name, COALESCE(l.company, '') AS lead_company
       FROM tasks t
       LEFT JOIN leads l ON l.id = t.lead_id AND l.tenant_id = t.tenant_id
       WHERE t.tenant_id = ?
       ORDER BY CASE t.status WHEN 'open' THEN 0 ELSE 1 END, t.due_date ASC, t.created_at DESC`
    )
    .bind(tid)
    .all();
  return results || [];
}

export async function createTask(db, tenantId, data) {
  const tid = requireTenant(tenantId);
  const title = sanitizeText(data.title || '', 240);
  if (!title || data.title.length > 240) throw new Error('Invalid task title.');
  if (data.due_date && !validDate(data.due_date)) throw new Error('Invalid due date.');
  const leadId = (data.lead_id || '').trim() || null;
  if (leadId) {
    const exists = await db.prepare('SELECT id FROM leads WHERE id = ? AND tenant_id = ?').bind(leadId, tid).first();
    if (!exists) throw new Error('Lead not found.');
  }
  const id = generateToken(10);
  const now = utcNowIso();
  await db
    .prepare(
      'INSERT INTO tasks (id, tenant_id, lead_id, title, due_date, status, assignee, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .bind(id, tid, leadId, title, sanitizeText(data.due_date || '', 40), 'open', sanitizeText(data.assignee || '', 80), now)
    .run();
  return { id, tenant_id: tid, lead_id: leadId, title, due_date: data.due_date || '', status: 'open', created_at: now };
}

export async function updateTask(db, tenantId, taskId, status) {
  const tid = requireTenant(tenantId);
  const clean = sanitizeEnum(status, VALID_TASK_STATUSES, 'open');
  const res = await db
    .prepare('UPDATE tasks SET status = ? WHERE id = ? AND tenant_id = ?')
    .bind(clean, taskId, tid)
    .run();
  return Number(res?.meta?.changes || 0) > 0;
}

export async function recordVisit(db, tenantId, data) {
  const tid = requireTenant(tenantId);
  const event = sanitizeText(data.event_name || 'pageview', 60);
  const view = (event === 'pageview' || event === 'page_timing') && /^[a-f0-9-]{32,36}$/i.test(data.view_id || '');
  const id = view ? tid + ':' + data.view_id : generateToken(10);
  const now = utcNowIso();
  const dwell = Math.max(0, Math.min(Math.round(Number(data.dwell_seconds || 0) || 0), 86400));
  const scroll = Math.max(0, Math.min(Math.round(Number(data.scroll_depth || 0) || 0), 100));
  await db
    .prepare(
      `INSERT INTO site_visits (
        id, tenant_id, visitor_id, session_id, page_url, page_path, page_title,
        referrer, referrer_domain, utm_source, utm_medium, utm_campaign,
        dwell_seconds, scroll_depth, event_name, cta_label, device_type,
        browser, os, screen_res, language, country, city, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        dwell_seconds = MAX(site_visits.dwell_seconds, excluded.dwell_seconds),
        scroll_depth = MAX(site_visits.scroll_depth, excluded.scroll_depth)
      WHERE site_visits.tenant_id = excluded.tenant_id AND site_visits.session_id = excluded.session_id
        AND site_visits.visitor_id = excluded.visitor_id AND site_visits.event_name = 'pageview'`
    )
    .bind(
      id,
      tid,
      sanitizeText(data.visitor_id || 'anon', 80),
      sanitizeText(data.session_id || id, 80),
      sanitizeText(data.page_url || '/', 500),
      sanitizeText(data.page_path || '/', 240),
      sanitizeText(data.page_title || '', 240),
      sanitizeText(data.referrer || '', 500),
      sanitizeText(data.referrer_domain || 'Direct', 160) || 'Direct',
      sanitizeText(data.utm_source || '', 120),
      sanitizeText(data.utm_medium || '', 120),
      sanitizeText(data.utm_campaign || '', 160),
      dwell,
      scroll,
      view ? 'pageview' : event,
      sanitizeText(data.cta_label || '', 160),
      sanitizeText(data.device_type || 'desktop', 30),
      sanitizeText(data.browser || 'Other', 40),
      sanitizeText(data.os || 'Other', 40),
      sanitizeText(data.screen_res || '', 30),
      sanitizeText(data.language || '', 30),
      sanitizeText(data.country || '', 60),
      sanitizeText(data.city || '', 80),
      now
    )
    .run();
  return { id, recorded_at: now };
}

async function averageLeadScore(db, tid) {
  let sum = 0;
  let count = 0;
  for await (const rows of exportLeadBatches(db, tid, {}, 'score')) {
    for (const row of rows) sum += computeLeadScore(row).score;
    count += rows.length;
  }
  return count ? Math.round(sum / count) : 0;
}

export async function getCrmAnalytics(db, tenantId, days = 30) {
  const tid = requireTenant(tenantId);
  const since = new Date(Date.now() - days * 86400 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const overdueCutoff = new Date(Date.now() - OVERDUE_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const [totalRow, statusRows, funnelRows, sourceRows, interestRows, campRows, dailyRows, pipeRow, wonRow, taskRow, overdueRow, avgScore] =
    await Promise.all([
      db.prepare('SELECT COUNT(*) AS c FROM leads WHERE tenant_id = ?').bind(tid).first(),
      db.prepare('SELECT status, COUNT(*) AS c, SUM(deal_value) AS v FROM leads WHERE tenant_id = ? GROUP BY status').bind(tid).all(),
      db.prepare('SELECT status, COUNT(*) AS c, SUM(deal_value) AS v FROM leads WHERE tenant_id = ? AND created_at >= ? GROUP BY status').bind(tid, since).all(),
      db.prepare("SELECT CASE WHEN source='ai_concierge' THEN 'ai_chat' ELSE source END AS channel, COUNT(*) AS c FROM leads WHERE tenant_id = ? GROUP BY channel ORDER BY c DESC").bind(tid).all(),
      db.prepare('SELECT interest, COUNT(*) AS c FROM leads WHERE tenant_id = ? GROUP BY interest ORDER BY c DESC LIMIT 8').bind(tid).all(),
      db.prepare('SELECT utm_source, utm_campaign, COUNT(*) AS c FROM leads WHERE tenant_id = ? GROUP BY utm_source, utm_campaign ORDER BY c DESC LIMIT 10').bind(tid).all(),
      db.prepare('SELECT substr(created_at, 1, 10) AS d, COUNT(*) AS c FROM leads WHERE tenant_id = ? AND created_at >= ? GROUP BY d ORDER BY d ASC').bind(tid, since).all(),
      db.prepare("SELECT COALESCE(SUM(deal_value), 0) AS v FROM leads WHERE tenant_id = ? AND status NOT IN ('won', 'lost')").bind(tid).first(),
      db.prepare("SELECT COALESCE(SUM(deal_value), 0) AS v FROM leads WHERE tenant_id = ? AND status = 'won'").bind(tid).first(),
      db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE tenant_id = ? AND status = 'open'").bind(tid).first(),
      db.prepare("SELECT COUNT(*) AS c FROM leads WHERE tenant_id = ? AND status = 'new' AND (first_contacted_at IS NULL OR first_contacted_at = '') AND created_at <= ?").bind(tid, overdueCutoff).first(),
      averageLeadScore(db, tid),
    ]);

  const total = Number(totalRow?.c || 0);
  const byStatus = {};
  for (const r of statusRows.results || []) {
    byStatus[r.status] = { count: Number(r.c || 0), value: Number(r.v || 0) };
  }
  const wonCount = byStatus.won?.count || 0;
  const qualifiedCount = (byStatus.qualified?.count || 0) + (byStatus.proposal?.count || 0) + wonCount;

  return {
    total_leads: total,
    new_leads: byStatus.new?.count || 0,
    overdue_count: Number(overdueRow?.c || 0),
    avg_score: avgScore,
    qualified_leads: qualifiedCount,
    won_leads: wonCount,
    conversion_rate: total ? Math.round((wonCount / total) * 1000) / 10 : 0,
    qualification_rate: total ? Math.round((qualifiedCount / total) * 1000) / 10 : 0,
    pipeline_value: Number(pipeRow?.v || 0),
    won_value: Number(wonRow?.v || 0),
    open_tasks: Number(taskRow?.c || 0),
    by_status: byStatus,
    funnel: Object.fromEntries(funnelRows.results.map(r => [r.status, { count: r.c, value: r.v }])),
    by_source: (sourceRows.results || []).map((r) => ({ source: r.channel, count: Number(r.c || 0) })),
    by_interest: (interestRows.results || []).map((r) => ({ interest: r.interest, count: Number(r.c || 0) })),
    by_campaign: (campRows.results || []).map((r) => ({
      utm_source: r.utm_source || 'Direct',
      utm_campaign: r.utm_campaign || '—',
      count: Number(r.c || 0),
    })),
    daily_trend: (dailyRows.results || []).map((r) => ({ day: r.d, count: Number(r.c || 0) })),
  };
}

export async function getWebAnalytics(db, tenantId, days = 30) {
  const tid = requireTenant(tenantId);
  const since = new Date(Date.now() - days * 86400 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const [summary, origRows, devRows, locRows, pageRows, ctaRows, dailyRows, recentRows] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS total_events,
                SUM(CASE WHEN event_name = 'pageview' THEN 1 ELSE 0 END) AS pageviews,
                COUNT(DISTINCT CASE WHEN event_name = 'pageview' THEN visitor_id END) AS unique_visitors,
                COUNT(DISTINCT CASE WHEN event_name = 'pageview' THEN session_id END) AS sessions,
                AVG(CASE WHEN event_name = 'pageview' THEN NULLIF(dwell_seconds, 0) END) AS avg_dwell,
                AVG(CASE WHEN event_name = 'pageview' THEN NULLIF(scroll_depth, 0) END) AS avg_scroll
         FROM site_visits WHERE tenant_id = ? AND created_at >= ?`
      )
      .bind(tid, since)
      .first(),
    db
      .prepare(
        `SELECT CASE WHEN utm_source != '' THEN utm_source ELSE referrer_domain END AS origin,
                COUNT(*) AS c, AVG(NULLIF(dwell_seconds, 0)) AS avg_d
         FROM site_visits WHERE tenant_id = ? AND created_at >= ? AND event_name = 'pageview'
         GROUP BY origin ORDER BY c DESC LIMIT 10`
      )
      .bind(tid, since)
      .all(),
    db
      .prepare('SELECT device_type, COUNT(*) AS c FROM site_visits WHERE tenant_id = ? AND created_at >= ? AND event_name = \'pageview\' GROUP BY device_type ORDER BY c DESC')
      .bind(tid, since)
      .all(),
    db
      .prepare('SELECT country, city, COUNT(*) AS c FROM site_visits WHERE tenant_id = ? AND created_at >= ? AND event_name = \'pageview\' GROUP BY country, city ORDER BY c DESC LIMIT 8')
      .bind(tid, since)
      .all(),
    db
      .prepare('SELECT page_path, COUNT(*) AS c, AVG(NULLIF(dwell_seconds, 0)) AS avg_d FROM site_visits WHERE tenant_id = ? AND created_at >= ? AND event_name = \'pageview\' GROUP BY page_path ORDER BY c DESC LIMIT 8')
      .bind(tid, since)
      .all(),
    db
      .prepare(`SELECT CASE WHEN event_name = 'ai_concierge_open' THEN 'ai_chat_open' ELSE event_name END AS action,
        cta_label, COUNT(*) AS c FROM site_visits WHERE tenant_id = ? AND created_at >= ?
        AND event_name NOT IN ('pageview', 'page_timing') GROUP BY action, cta_label ORDER BY c DESC LIMIT 10`)
      .bind(tid, since)
      .all(),
    db
      .prepare('SELECT substr(created_at, 1, 10) AS d, COUNT(*) AS c FROM site_visits WHERE tenant_id = ? AND created_at >= ? AND event_name = \'pageview\' GROUP BY d ORDER BY d ASC')
      .bind(tid, since)
      .all(),
    db
      .prepare(
        `SELECT page_path, referrer_domain, utm_source, utm_campaign, dwell_seconds,
                scroll_depth, event_name, cta_label, device_type, browser, os,
                country, city, created_at
         FROM site_visits WHERE tenant_id = ? AND created_at >= ? AND event_name = 'pageview' ORDER BY created_at DESC LIMIT 30`
      )
      .bind(tid, since)
      .all(),
  ]);

  return {
    total_events: Number(summary?.total_events || 0),
    pageviews: Number(summary?.pageviews || 0),
    unique_visitors: Number(summary?.unique_visitors || 0),
    sessions: Number(summary?.sessions || 0),
    avg_dwell_seconds: Math.round(Number(summary?.avg_dwell || 0) * 10) / 10,
    avg_scroll_depth: Math.round(Number(summary?.avg_scroll || 0) * 10) / 10,
    by_origin: (origRows.results || []).map((r) => ({
      origin: r.origin || 'Direct',
      visits: Number(r.c || 0),
      avg_dwell: Math.round(Number(r.avg_d || 0) * 10) / 10,
    })),
    by_device: (devRows.results || []).map((r) => ({ device: r.device_type, count: Number(r.c || 0) })),
    by_location: (locRows.results || []).map((r) => ({
      location: [r.city, r.country].filter(Boolean).join(', ') || 'Unknown',
      count: Number(r.c || 0),
    })),
    top_pages: (pageRows.results || []).map((r) => ({
      path: r.page_path,
      visits: Number(r.c || 0),
      avg_dwell: Math.round(Number(r.avg_d || 0) * 10) / 10,
    })),
    cta_events: (ctaRows.results || []).map((r) => ({
      event: r.action,
      label: r.cta_label || '—',
      count: Number(r.c || 0),
    })),
    daily_trend: (dailyRows.results || []).map((r) => ({ day: r.d, visits: Number(r.c || 0) })),
    recent_visits: recentRows.results || [],
  };
}

export async function reserveAiQuota(db, tenantId, env) {
  const tid = requireTenant(tenantId);
  const today = utcToday();
  const tenant = await getTenant(db, tid);
  const tCap = Number(tenant?.daily_ai_limit || 250);
  const tokCap = Number(tenant?.daily_token_limit || 300000);
  const gCap = Number(env?.AI_GLOBAL_DAILY_LIMIT || 1000);

  const [uRow, gRow] = await Promise.all([
    db.prepare('SELECT calls_count, tokens_count FROM ai_usage WHERE usage_date = ? AND tenant_id = ?').bind(today, tid).first(),
    db.prepare('SELECT COALESCE(SUM(calls_count), 0) AS total FROM ai_usage WHERE usage_date = ?').bind(today).first(),
  ]);

  if (Number(uRow?.calls_count || 0) >= tCap) return { allowed: false, reason: 'Tenant daily AI call quota reached.' };
  if (Number(gRow?.total || 0) >= gCap) return { allowed: false, reason: 'Global daily AI call quota reached.' };
  if (Number(uRow?.tokens_count || 0) >= tokCap) return { allowed: false, reason: 'Tenant daily AI token quota reached.' };

  await db
    .prepare(
      `INSERT INTO ai_usage (usage_date, tenant_id, calls_count, tokens_count)
       VALUES (?, ?, 1, 0)
       ON CONFLICT(usage_date, tenant_id) DO UPDATE SET calls_count = calls_count + 1`
    )
    .bind(today, tid)
    .run();

  return { allowed: true, reason: 'ok' };
}

export async function recordAiTokens(db, tenantId, totalTokens) {
  const tid = requireTenant(tenantId);
  const tokens = Math.max(0, Math.round(Number(totalTokens || 0)));
  if (!tokens) return;
  const today = utcToday();
  await db
    .prepare(
      `INSERT INTO ai_usage (usage_date, tenant_id, calls_count, tokens_count)
       VALUES (?, ?, 0, ?)
       ON CONFLICT(usage_date, tenant_id) DO UPDATE SET tokens_count = tokens_count + ?`
    )
    .bind(today, tid, tokens, tokens)
    .run();
}

export const VALID_SUPPORT_STATUSES = ['open', 'resolved'];
export const VALID_SUPPORT_CATEGORIES = ['bug', 'visual', 'data', 'agent', 'suggestion'];
export const VALID_SUPPORT_PRIORITIES = ['low', 'normal', 'urgent'];

export async function ensureSupportTable(db) {
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS support_tickets (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        reporter_name TEXT NOT NULL DEFAULT '',
        reporter_username TEXT NOT NULL DEFAULT '',
        subject TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'bug',
        priority TEXT NOT NULL DEFAULT 'normal',
        message TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        email_sent INTEGER NOT NULL DEFAULT 0,
        email_error TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        created_at TEXT NOT NULL
      )`
    ),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_support_tenant_created ON support_tickets(tenant_id, created_at DESC)'),
  ]);
}

export async function createSupportTicket(db, tenantId, data) {
  const tid = requireTenant(tenantId);
  await ensureSupportTable(db);
  const subject = sanitizeText(data.subject || '', 160);
  const message = sanitizeText(data.message || '', 4000);
  if (!subject || !message) throw new Error('Subject and description are required.');
  const category = sanitizeEnum(data.category || 'bug', VALID_SUPPORT_CATEGORIES, 'bug');
  const priority = sanitizeEnum(data.priority || 'normal', VALID_SUPPORT_PRIORITIES, 'normal');
  const attachments = Array.isArray(data.attachments) ? data.attachments.slice(0, 3) : [];
  const id = `sup_${generateToken(8)}`;
  const now = utcNowIso();
  await db
    .prepare(
      `INSERT INTO support_tickets
       (id, tenant_id, reporter_name, reporter_username, subject, category, priority, message, attachments_json, email_sent, email_error, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`
    )
    .bind(
      id,
      tid,
      sanitizeText(data.reporter_name || '', 120),
      sanitizeText(data.reporter_username || '', 120),
      subject,
      category,
      priority,
      message,
      JSON.stringify(attachments),
      data.email_sent ? 1 : 0,
      sanitizeText(data.email_error || '', 240),
      now
    )
    .run();
  return {
    id,
    subject,
    category,
    priority,
    message,
    attachments,
    email_sent: Boolean(data.email_sent),
    email_error: data.email_error || '',
    status: 'open',
    reporter_name: sanitizeText(data.reporter_name || '', 120),
    created_at: now,
  };
}

export async function listSupportTickets(db, tenantId, limit = 30) {
  const tid = requireTenant(tenantId);
  await ensureSupportTable(db);
  const { results } = await db
    .prepare(
      `SELECT id, reporter_name, reporter_username, subject, category, priority, message, attachments_json, email_sent, email_error, status, created_at
       FROM support_tickets WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?`
    )
    .bind(tid, Math.max(1, Math.min(limit, 100)))
    .all();
  return (results || []).map((row) => {
    let attachments = [];
    try { attachments = JSON.parse(row.attachments_json || '[]'); } catch { attachments = []; }
    return {
      ...row,
      attachments: Array.isArray(attachments) ? attachments : [],
      email_sent: Boolean(row.email_sent),
    };
  });
}

export async function notifyLeadAssigned(db, env, tenantId, lead) {
  try {
    if (!lead || !lead.assigned_to) return { sent: false, reason: 'No assigned rep.' };
    const resendKey = typeof env?.RESEND_API_KEY === 'string' ? env.RESEND_API_KEY.trim() : '';
    if (!resendKey) return { sent: false, reason: 'RESEND_API_KEY not configured.' };
    const ownerEmail =
      (typeof env?.OWNER_EMAIL === 'string' && env.OWNER_EMAIL.trim()) ||
      (typeof env?.SUPPORT_EMAIL === 'string' && env.SUPPORT_EMAIL.trim()) ||
      'ctapls2021@gmail.com';
    const fromEmail =
      (typeof env?.SUPPORT_FROM_EMAIL === 'string' && env.SUPPORT_FROM_EMAIL.trim()) ||
      'Swift CRM <onboarding@resend.dev>';

    const reps = await listSalesReps(db, tenantId);
    const rep = reps.find((r) => normalize(r.name) === normalize(lead.assigned_to)) || null;
    const recipients = Array.from(
      new Set([ownerEmail, rep?.email || ''].map((e) => e.trim().toLowerCase()).filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)))
    );
    if (!recipients.length) return { sent: false, reason: 'No valid recipients.' };

    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const caTime = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      timeZoneName: 'short',
    }).format(new Date());
    const utcTime = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    const shiftText = rep ? `${rep.shift === 'morning' ? 'Morning (08:00–14:00 PT)' : 'Afternoon (14:00–21:00 PT)'}` : '—';

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromEmail,
        to: recipients,
        subject: `[Swift CRM] Lead assigned: ${lead.name} → ${lead.assigned_to}`,
        html:
          `<div style="font-family:Arial,sans-serif;max-width:600px;color:#14131a">` +
          `<h2 style="background:#0d0d11;color:#fff;padding:14px 18px;border-bottom:3px solid #7436bb;margin:0">New Lead Assigned</h2>` +
          `<div style="padding:16px 18px;border:1px solid #e3deee">` +
          `<p><strong>Lead:</strong> ${esc(lead.name)}</p>` +
          `<p><strong>Phone:</strong> ${esc(lead.phone || '—')} &nbsp;|&nbsp; <strong>Email:</strong> ${esc(lead.email || '—')}</p>` +
          `<p><strong>Company:</strong> ${esc(lead.company || '—')} &nbsp;|&nbsp; <strong>Interest:</strong> ${esc(lead.interest || '—')}</p>` +
          `<p><strong>Score / Priority:</strong> ${esc(lead.lead_score ?? '—')}/100 (${esc(String(lead.priority || '').toUpperCase())})</p>` +
          `<p><strong>Assigned Rep:</strong> ${esc(lead.assigned_to)} (${esc(shiftText)})</p>` +
          `<p><strong>Time:</strong> ${esc(caTime)} (${esc(utcTime)})</p>` +
          `<p style="margin-top:14px"><a href="https://swift.gdtwo.com/crm/" style="background:#7436bb;color:#fff;padding:10px 16px;text-decoration:none;border-radius:6px;font-weight:bold">Open Swift CRM</a></p>` +
          `</div></div>`,
      }),
      signal: AbortSignal.timeout(10000),
    });
    return { sent: res.ok, reason: res.ok ? 'ok' : `HTTP ${res.status}` };
  } catch (err) {
    return { sent: false, reason: err?.message || 'error' };
  }
}

export async function updateSupportTicketStatus(db, tenantId, ticketId, status) {
  const tid = requireTenant(tenantId);
  await ensureSupportTable(db);
  const clean = sanitizeEnum(status, VALID_SUPPORT_STATUSES, 'open');
  const res = await db
    .prepare('UPDATE support_tickets SET status = ? WHERE id = ? AND tenant_id = ?')
    .bind(clean, ticketId, tid)
    .run();
  return Number(res?.meta?.changes || 0) > 0;
}
