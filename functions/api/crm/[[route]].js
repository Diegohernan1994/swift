/**
 * Catch-all Cloudflare Pages Function for Swift Mini-CRM (/api/crm/*).
 * Requires Cloudflare D1 binding named "DB".
 *
 * Explicit CSRF exemptions:
 *  - POST /api/crm/auth/setup           (only if ALLOW_SETUP=1 and 0 users in D1)
 *  - POST /api/crm/auth/login           (unauthenticated credential exchange)
 *  - POST /api/crm/webhook/leads/*      (HMAC-SHA256 + timestamp + event-id anti-replay)
 *  - POST /api/crm/webhook/analytics/*  (HMAC-SHA256 + timestamp + event-id anti-replay)
 */

import { askCrmCopilot, resolveContact } from '../_crm_answers.js';
import { validateFields } from '../_crm_identity.js';
import { draftFirstResponse, synthesizeSpeechCloudflare, transcribeAudioCloudflare } from '../_crm_copilot.js';
import {
  addLeadNote,
  countLeads,
  countUsers,
  createLead,
  createSalesRep,
  createSession,
  createSupportTicket,
  createTask,
  createUser,
  deleteLead,
  deleteSession,
  ensureDefaultTenant,
  exportLeadBatches,
  getCaliforniaHour,
  getCrmAnalytics,
  getLead,
  getSession,
  getTenant,
  getUserByUsername,
  getWebAnalytics,
  listLeads,
  listRecentCallClicks,
  listSalesReps,
  listSupportTickets,
  listTasks,
  listWebhookEvents,
  notifyLeadAssigned,
  recordCallClick,
  recordVisit,
  resolveOwner,
  VALID_LEAD_STATUSES,
  VALID_PRIORITIES,
  VALID_TASK_STATUSES,
  registerWebhookEventAtomic,
  rotateWebhookSecret,
  updateLead,
  updateSalesRep,
  updateSupportTicketStatus,
  updateTask,
} from '../_crm_db.js';
import {
  buildSecurityHeaders,
  computeWebhookSignature,
  generateToken,
  jsonResponse,
  makeSessionCookie,
  parseCookie,
  sanitizeText,
  SESSION_COOKIE_NAME,
  timingSafeEqual,
  verifyPassword,
  verifyWebhookRequest,
} from '../_crm_security.js';
import { checkRateLimit, getClientIp, getEnv } from '../_shared.js';

const CSV_FIELDS = [
  'id', 'name', 'email', 'phone', 'company', 'status', 'priority', 'deal_value',
  'interest', 'source', 'city', 'website', 'message', 'ai_summary', 'page_url',
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
  'assigned_to', 'submission_date_time', 'created_at',
];

function csvEscape(val) {
  const s = String(val ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function leadError(db, tid, data, leadId) {
  const error = validateFields(data);
  if (error) return error;
  if ('status' in data && !VALID_LEAD_STATUSES.includes(data.status)) return 'Invalid stage.';
  if ('priority' in data && !VALID_PRIORITIES.includes(data.priority)) return 'Invalid priority.';
  if (data.assigned_to) {
    const owner = await resolveOwner(db, tid, data.assigned_to, data.owner_id);
    if (owner) data.assigned_to = owner.name;
    else if (!leadId || data.owner_id || (await getLead(db, tid, leadId))?.assigned_to !== data.assigned_to) {
      return 'Choose one active sales rep.';
    }
  }
  return '';
}

function leadFilters(url) {
  return Object.fromEntries(['status', 'source', 'priority', 'search'].map(key => [key, url.searchParams.get(key) || '']));
}

function exportLeads(db, tenantId, url, request) {
  const json = url.searchParams.get('format')?.toLowerCase() === 'json';
  const batches = exportLeadBatches(db, tenantId, leadFilters(url));
  const encoder = new TextEncoder();
  let count = 0;
  const stream = new ReadableStream({
    start(controller) {
      const head = json ? `{"exported_at":"${new Date().toISOString()}","leads":[` : '\ufeff' + CSV_FIELDS.join(',') + '\r\n';
      controller.enqueue(encoder.encode(head));
    },
    async pull(controller) {
      const { done, value } = await batches.next();
      if (done) {
        if (json) controller.enqueue(encoder.encode(`],"count":${count}}`));
        controller.close();
        return;
      }
      const chunk = json
        ? (count ? ',' : '') + value.map(row => JSON.stringify(row)).join(',')
        : value.map(row => CSV_FIELDS.map(key => csvEscape(row[key])).join(',')).join('\r\n') + '\r\n';
      controller.enqueue(encoder.encode(chunk));
      count += value.length;
    },
    cancel() { return batches.return(); },
  });
  return new Response(stream, {
    headers: {
      ...buildSecurityHeaders(request),
      'Content-Type': (json ? 'application/json' : 'text/csv') + '; charset=utf-8',
      'Content-Disposition': `attachment; filename="swift-crm-leads.${json ? 'json' : 'csv'}"`,
    },
  });
}

async function readJson(request, maxBytes = 128000) {
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > maxBytes) {
    return { error: 'Payload too large.', status: 413 };
  }
  if (!raw) return { data: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: 'Expected JSON object.', status: 400 };
    }
    return { data: parsed };
  } catch {
    return { error: 'Invalid JSON body.', status: 400 };
  }
}

async function requireAuth(request, db, requireCsrf = false) {
  const token = parseCookie(request, SESSION_COOKIE_NAME);
  const session = await getSession(db, token);
  if (!session) {
    return { errorRes: jsonResponse(request, 401, { ok: false, error: 'Authentication required.' }) };
  }
  if (requireCsrf) {
    const provided = (request.headers.get('x-csrf-token') || '').trim();
    if (!provided || !timingSafeEqual(provided, session.csrf_token)) {
      return { errorRes: jsonResponse(request, 403, { ok: false, error: 'Invalid or missing CSRF token.' }) };
    }
  }
  return { session };
}

export async function onRequest(context) {
  const { request, env, params } = context;
  const method = request.method.toUpperCase();
  const segments = Array.isArray(params.route) ? params.route : params.route ? [params.route] : [];
  const route = segments.join('/');
  const url = new URL(request.url);
  const db = env?.DB;

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: buildSecurityHeaders(request) });
  }

  if (!db) {
    return jsonResponse(request, 503, {
      ok: false,
      error: 'Cloudflare D1 binding "DB" is not configured yet. Bind a D1 database named DB in Cloudflare Pages Settings -> Bindings.',
    });
  }

  try {
    await ensureDefaultTenant(db);
  } catch (err) {
    return jsonResponse(request, 503, {
      ok: false,
      error: 'D1 tables not initialized yet. Run crm-d1-schema.sql in Cloudflare D1 Console.',
    });
  }

  const voiceMode = getEnv(env, 'OPENAI_API_KEY') ? 'hybrid_openai' : 'browser';

  // ---------- AUTH ----------
  if (method === 'GET' && route === 'auth/me') {
    const allowSetup = getEnv(env, 'ALLOW_SETUP') === '1';
    const userCount = await countUsers(db);
    const setupAllowed = allowSetup && userCount === 0;
    const token = parseCookie(request, SESSION_COOKIE_NAME);
    const session = await getSession(db, token);
    if (!session) {
      return jsonResponse(request, 200, { ok: true, authenticated: false, setupAllowed, voiceMode });
    }
    const tenant = await getTenant(db, session.tenant_id);
    return jsonResponse(request, 200, {
      ok: true,
      authenticated: true,
      setupAllowed: false,
      csrfToken: session.csrf_token,
      user: {
        id: session.user_id,
        username: session.username,
        full_name: session.full_name,
        role: session.role,
      },
      tenant: {
        id: tenant?.id || session.tenant_id,
        name: tenant?.name || 'Swift Ad Solutions',
        domain: tenant?.domain || 'swiftadsolutions.com',
      },
      voiceMode,
    });
  }

  if (method === 'POST' && route === 'auth/setup') {
    const allowSetup = getEnv(env, 'ALLOW_SETUP') === '1';
    const userCount = await countUsers(db);
    if (!allowSetup || userCount > 0) {
      return jsonResponse(request, 403, { ok: false, error: 'Setup is disabled. Set ALLOW_SETUP=1 only for initial admin creation.' });
    }
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const tenant = await ensureDefaultTenant(db);
    try {
      const user = await createUser(
        db,
        tenant.id,
        parsed.data.username,
        parsed.data.password,
        'superadmin',
        parsed.data.full_name || 'Swift Admin'
      );
      const sess = await createSession(db, user.id, tenant.id);
      return jsonResponse(
        request,
        201,
        { ok: true, user, csrfToken: sess.csrf_token },
        { 'Set-Cookie': makeSessionCookie(request, sess.token) }
      );
    } catch (err) {
      return jsonResponse(request, 400, { ok: false, error: err?.message || 'Setup failed.' });
    }
  }

  if (method === 'POST' && route === 'auth/login') {
    const ip = getClientIp(request);
    const rIp = checkRateLimit(`crm-login:ip:${ip}`, 5, 15 * 60 * 1000);
    if (!rIp.allowed) {
      return jsonResponse(request, 429, { ok: false, error: 'Too many login attempts.' }, { 'Retry-After': String(rIp.retryAfterSec) });
    }
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const username = sanitizeText(parsed.data.username || '', 80).toLowerCase();
    const password = String(parsed.data.password || '');
    if (!username || !password) {
      return jsonResponse(request, 400, { ok: false, error: 'Username and password are required.' });
    }
    const rAcc = checkRateLimit(`crm-login:user:${username}`, 5, 15 * 60 * 1000);
    if (!rAcc.allowed) {
      return jsonResponse(request, 429, { ok: false, error: 'Account temporarily locked.' }, { 'Retry-After': String(rAcc.retryAfterSec) });
    }
    const user = await getUserByUsername(db, username);
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      return jsonResponse(request, 401, { ok: false, error: 'Invalid credentials.' });
    }
    const sess = await createSession(db, user.id, user.tenant_id);
    return jsonResponse(
      request,
      200,
      {
        ok: true,
        csrfToken: sess.csrf_token,
        user: { id: user.id, username: user.username, full_name: user.full_name, role: user.role },
      },
      { 'Set-Cookie': makeSessionCookie(request, sess.token) }
    );
  }

  if (method === 'POST' && route === 'auth/logout') {
    const auth = await requireAuth(request, db, true);
    if (auth.errorRes) return auth.errorRes;
    await deleteSession(db, auth.session.token);
    return jsonResponse(request, 200, { ok: true }, { 'Set-Cookie': makeSessionCookie(request, '', 0) });
  }

  // ---------- SIGNED SERVER-TO-SERVER WEBHOOKS ----------
  if (method === 'POST' && segments[0] === 'webhook' && segments[1] === 'leads' && segments[2]) {
    const ip = getClientIp(request);
    const rIp = checkRateLimit(`crm-wh-leads:${ip}`, 30, 60 * 1000);
    if (!rIp.allowed) return jsonResponse(request, 429, { ok: false, error: 'Rate limit exceeded.' });

    const tenant = await getTenant(db, segments[2]);
    if (!tenant) return jsonResponse(request, 401, { ok: false, error: 'Unauthorized webhook target.' });

    const rawBody = await request.text();
    const check = await verifyWebhookRequest(
      tenant.webhook_secret,
      request.headers.get('x-swift-timestamp'),
      request.headers.get('x-swift-event-id'),
      request.headers.get('x-swift-signature'),
      rawBody
    );
    if (!check.ok) return jsonResponse(request, 401, { ok: false, error: check.reason });

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return jsonResponse(request, 400, { ok: false, error: 'Invalid JSON.' });
    }

    const isNew = await registerWebhookEventAtomic(
      db,
      tenant.id,
      request.headers.get('x-swift-event-id'),
      'leads',
      ip,
      payload.name || payload.email || 'lead'
    );
    if (!isNew) return jsonResponse(request, 409, { ok: false, error: 'Duplicate event (replay rejected).' });

    const lead = await createLead(db, tenant.id, payload);
    return jsonResponse(request, 200, { ok: true, lead_id: lead.id });
  }

  if (method === 'POST' && segments[0] === 'webhook' && segments[1] === 'analytics' && segments[2]) {
    const ip = getClientIp(request);
    const rIp = checkRateLimit(`crm-wh-an:${ip}`, 120, 60 * 1000);
    if (!rIp.allowed) return jsonResponse(request, 429, { ok: false, error: 'Rate limit exceeded.' });

    const tenant = await getTenant(db, segments[2]);
    if (!tenant) return jsonResponse(request, 401, { ok: false, error: 'Unauthorized analytics target.' });

    const rawBody = await request.text();
    const check = await verifyWebhookRequest(
      tenant.analytics_secret,
      request.headers.get('x-swift-timestamp'),
      request.headers.get('x-swift-event-id'),
      request.headers.get('x-swift-signature'),
      rawBody
    );
    if (!check.ok) return jsonResponse(request, 401, { ok: false, error: check.reason });

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return jsonResponse(request, 400, { ok: false, error: 'Invalid JSON.' });
    }

    const isNew = await registerWebhookEventAtomic(
      db,
      tenant.id,
      request.headers.get('x-swift-event-id'),
      'analytics',
      ip,
      `${payload.event_name || 'pageview'} ${payload.page_path || '/'}`
    );
    if (!isNew) return jsonResponse(request, 409, { ok: false, error: 'Duplicate analytics event.' });

    const visit = await recordVisit(db, tenant.id, payload);
    return jsonResponse(request, 200, { ok: true, visit_id: visit.id });
  }

  // ---------- AUTHENTICATED CRM ROUTES ----------
  const isMutation = !['GET', 'HEAD'].includes(method);
  const auth = await requireAuth(request, db, isMutation);
  if (auth.errorRes) return auth.errorRes;
  const { session } = auth;
  const tid = session.tenant_id;

  // Leads
  if (method === 'GET' && route === 'leads') {
    const filters = leadFilters(url);
    const compact = url.searchParams.get('view') === 'board';
    const limit = compact ? 500 : 50;
    const total = await countLeads(db, tid, filters);
    const requested = Math.max(1, parseInt(url.searchParams.get('page'), 10) || 1);
    const page = Math.min(requested, Math.max(1, Math.ceil(total / limit)));
    const leads = await listLeads(db, tid, { ...filters, compact, limit, offset: (page - 1) * limit });
    return jsonResponse(request, 200, { ok: true, leads, total, page, limit });
  }

  if (method === 'POST' && route === 'leads') {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    if (!String(parsed.data.name || '').trim()) {
      return jsonResponse(request, 400, { ok: false, error: 'Lead name is required.' });
    }
    const error = await leadError(db, tid, parsed.data);
    if (error) return jsonResponse(request, 400, { ok: false, error });
    const lead = await createLead(db, tid, { source: 'manual', ...parsed.data });
    const emailNotify = await notifyLeadAssigned(db, env, tid, lead);
    return jsonResponse(request, 201, { ok: true, lead, assignmentEmailSent: emailNotify.sent });
  }

  if (method === 'GET' && route === 'leads/export') {
    return exportLeads(db, tid, url, request);
  }

  if (segments[0] === 'leads' && segments[1] && segments.length === 2) {
    const leadId = segments[1];
    if (method === 'GET') {
      const lead = await getLead(db, tid, leadId);
      return lead
        ? jsonResponse(request, 200, { ok: true, lead })
        : jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
    }
    if (method === 'PATCH') {
      const parsed = await readJson(request);
      if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
      const error = await leadError(db, tid, parsed.data, leadId);
      if (error) return jsonResponse(request, 400, { ok: false, error });
      const prev = await getLead(db, tid, leadId);
      const updated = await updateLead(db, tid, leadId, parsed.data);
      let assignmentEmailSent = false;
      if (updated && updated.assigned_to && prev && updated.assigned_to !== prev.assigned_to) {
        const emailNotify = await notifyLeadAssigned(db, env, tid, updated);
        assignmentEmailSent = emailNotify.sent;
      }
      return updated
        ? jsonResponse(request, 200, { ok: true, lead: updated, assignmentEmailSent })
        : jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
    }
    if (method === 'DELETE') {
      const ok = await deleteLead(db, tid, leadId);
      return ok
        ? jsonResponse(request, 200, { ok: true })
        : jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
    }
  }

  if (method === 'POST' && segments[0] === 'leads' && segments[1] && segments[2] === 'notes') {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    try {
      const note = await addLeadNote(db, tid, segments[1], session.full_name || session.username, parsed.data.body);
      return note
        ? jsonResponse(request, 201, { ok: true, note })
        : jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
    } catch (err) {
      return jsonResponse(request, 400, { ok: false, error: err?.message || 'Invalid note.' });
    }
  }

  if (method === 'POST' && segments[0] === 'leads' && segments[1] && segments[2] === 'draft') {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const lead = await getLead(db, tid, segments[1]);
    if (!lead) return jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
    const channel = parsed.data.channel === 'sms' ? 'sms' : 'email';
    const lang = parsed.data.lang === 'es' ? 'es' : 'en';
    const draft = await draftFirstResponse(db, env, tid, lead, channel, lang);
    return jsonResponse(request, 200, { ok: true, ...draft });
  }

  if (method === 'POST' && segments[0] === 'leads' && segments[1] && segments[2] === 'call-click') {
    const click = await recordCallClick(db, tid, segments[1], session.full_name || session.username);
    return click
      ? jsonResponse(request, 201, { ok: true, click })
      : jsonResponse(request, 404, { ok: false, error: 'Lead not found.' });
  }

  // Sales Team & Shifts
  if (method === 'GET' && route === 'team') {
    const [reps, recentClicks] = await Promise.all([
      listSalesReps(db, tid),
      listRecentCallClicks(db, tid, 50),
    ]);
    return jsonResponse(request, 200, {
      ok: true,
      california_hour: getCaliforniaHour(),
      reps,
      recent_clicks: recentClicks,
    });
  }

  if (method === 'POST' && route === 'team') {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    try {
      const rep = await createSalesRep(db, tid, parsed.data);
      return jsonResponse(request, 201, { ok: true, rep });
    } catch (err) {
      return jsonResponse(request, 400, { ok: false, error: err?.message || 'Invalid sales rep.' });
    }
  }

  if (method === 'PATCH' && segments[0] === 'team' && segments[1]) {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    let updated;
    try {
      updated = await updateSalesRep(db, tid, segments[1], parsed.data);
    } catch (err) {
      return jsonResponse(request, 400, { ok: false, error: err?.message || 'Invalid sales rep.' });
    }
    return updated
      ? jsonResponse(request, 200, { ok: true, rep: updated })
      : jsonResponse(request, 404, { ok: false, error: 'Sales rep not found.' });
  }

  // Tasks
  if (method === 'GET' && route === 'tasks') {
    return jsonResponse(request, 200, { ok: true, tasks: await listTasks(db, tid) });
  }
  if (method === 'POST' && route === 'tasks') {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    try {
      const task = await createTask(db, tid, { assignee: session.full_name || session.username, ...parsed.data });
      return jsonResponse(request, 201, { ok: true, task });
    } catch (err) {
      return jsonResponse(request, 400, { ok: false, error: err?.message || 'Invalid task.' });
    }
  }
  if (method === 'PATCH' && segments[0] === 'tasks' && segments[1]) {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    if (!VALID_TASK_STATUSES.includes(parsed.data.status)) return jsonResponse(request, 400, { ok: false, error: 'Invalid task status.' });
    const ok = await updateTask(db, tid, segments[1], parsed.data.status);
    return ok ? jsonResponse(request, 200, { ok: true }) : jsonResponse(request, 404, { ok: false, error: 'Task not found.' });
  }

  // Support Reports & Screenshots
  if (method === 'GET' && route === 'support') {
    const tickets = await listSupportTickets(db, tid, 30);
    const supportEmail = getEnv(env, 'SUPPORT_EMAIL') || 'ctapls2021@gmail.com';
    const emailEnabled = Boolean(getEnv(env, 'RESEND_API_KEY'));
    return jsonResponse(request, 200, { ok: true, supportEmail, emailEnabled, tickets });
  }

  if (method === 'POST' && route === 'support') {
    const parsed = await readJson(request, 5_500_000);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const subject = sanitizeText(parsed.data.subject || '', 160);
    const message = sanitizeText(parsed.data.message || '', 4000);
    if (!subject || !message) {
      return jsonResponse(request, 400, { ok: false, error: 'Subject and description are required.' });
    }
    const rawAttachments = Array.isArray(parsed.data.attachments) ? parsed.data.attachments.slice(0, 3) : [];
    const attachments = [];
    for (const att of rawAttachments) {
      const dataUrl = String(att?.dataUrl || '');
      const match = dataUrl.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
      if (!match) continue;
      if (match[2].length > 1_800_000) continue;
      const ext = match[1] === 'image/jpeg' ? 'jpg' : match[1].split('/')[1];
      const name = sanitizeText(att?.name || `screenshot-${attachments.length + 1}.${ext}`, 100);
      attachments.push({ name, type: match[1], dataUrl, base64: match[2] });
    }

    const supportEmail = getEnv(env, 'SUPPORT_EMAIL') || 'ctapls2021@gmail.com';
    const resendKey = getEnv(env, 'RESEND_API_KEY');
    const fromEmail = getEnv(env, 'SUPPORT_FROM_EMAIL') || 'Swift CRM Support <onboarding@resend.dev>';
    const reporterName = session.full_name || session.username;

    let emailSent = false;
    let emailError = '';
    if (resendKey) {
      const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${resendKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: fromEmail,
            to: [supportEmail],
            subject: `[Swift CRM Support] [${String(parsed.data.priority || 'normal').toUpperCase()}] ${subject}`,
            html:
              `<div style="font-family:Arial,sans-serif;max-width:600px;color:#14131a">` +
              `<h2 style="background:#0d0d11;color:#fff;padding:14px 18px;border-bottom:3px solid #7436bb;margin:0">Swift CRM — Support Report</h2>` +
              `<div style="padding:16px 18px;border:1px solid #e3deee">` +
              `<p><strong>From:</strong> ${esc(reporterName)} (${esc(session.username)})</p>` +
              `<p><strong>Category:</strong> ${esc(parsed.data.category || 'bug')} &nbsp;|&nbsp; <strong>Priority:</strong> ${esc(parsed.data.priority || 'normal')}</p>` +
              `<p><strong>Subject:</strong> ${esc(subject)}</p>` +
              `<div style="background:#f6f4fa;padding:12px;border-left:4px solid #7436bb;white-space:pre-wrap;margin-top:10px">${esc(message)}</div>` +
              `<p style="font-size:12px;color:#666;margin-top:14px">Attachments: ${attachments.length}</p>` +
              `</div></div>`,
            attachments: attachments.map((a) => ({
              filename: a.name,
              content: a.base64,
            })),
          }),
          signal: AbortSignal.timeout(15000),
        });
        if (res.ok) {
          emailSent = true;
        } else {
          emailError = `Email API returned ${res.status}`;
        }
      } catch (err) {
        emailError = err?.message || 'Email delivery failed';
      }
    } else {
      emailError = 'RESEND_API_KEY not configured';
    }

    const storedAttachments = attachments.map(({ name, type, dataUrl }) => ({ name, type, dataUrl }));
    try {
      const ticket = await createSupportTicket(db, tid, {
        reporter_name: reporterName,
        reporter_username: session.username,
        subject,
        category: parsed.data.category,
        priority: parsed.data.priority,
        message,
        attachments: storedAttachments,
        email_sent: emailSent,
        email_error: emailError,
      });
      return jsonResponse(request, 201, { ok: true, ticket, emailSent, supportEmail, emailEnabled: Boolean(resendKey) });
    } catch (err) {
      return jsonResponse(request, 400, { ok: false, error: err?.message || 'Could not save support report.' });
    }
  }

  if (method === 'PATCH' && segments[0] === 'support' && segments[1]) {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const status = parsed.data.status === 'resolved' ? 'resolved' : 'open';
    const ok = await updateSupportTicketStatus(db, tid, segments[1], status);
    return ok ? jsonResponse(request, 200, { ok: true }) : jsonResponse(request, 404, { ok: false, error: 'Ticket not found.' });
  }

  // Analytics
  if (method === 'GET' && route === 'analytics/crm') {
    const days = Math.max(1, Math.min(Number(url.searchParams.get('days') || 30) || 30, 365));
    return jsonResponse(request, 200, { ok: true, analytics: await getCrmAnalytics(db, tid, days) });
  }
  if (method === 'GET' && route === 'analytics/web') {
    const days = Math.max(1, Math.min(Number(url.searchParams.get('days') || 30) || 30, 365));
    return jsonResponse(request, 200, { ok: true, analytics: await getWebAnalytics(db, tid, days) });
  }

  // Webhooks config, rotate & test
  if (method === 'GET' && route === 'webhooks/config') {
    const tenant = await getTenant(db, tid);
    const origin = url.origin;
    const leadUrl = `${origin}/api/crm/webhook/leads/${tenant.id}`;
    const anUrl = `${origin}/api/crm/webhook/analytics/${tenant.id}`;
    const events = await listWebhookEvents(db, tid, 30);
    return jsonResponse(request, 200, {
      ok: true,
      tenant_id: tenant.id,
      leads_webhook_url: leadUrl,
      leads_webhook_secret: tenant.webhook_secret,
      analytics_webhook_url: anUrl,
      analytics_webhook_secret: tenant.analytics_secret,
      cloudflare_env_snippet:
        `# Direct D1 is already active on this site!\n` +
        `# Use these variables on ANY external landing page or client site:\n` +
        `LEAD_WEBHOOK_URL=${leadUrl}\n` +
        `LEAD_WEBHOOK_SECRET=${tenant.webhook_secret}\n` +
        `ANALYTICS_WEBHOOK_URL=${anUrl}\n` +
        `ANALYTICS_WEBHOOK_SECRET=${tenant.analytics_secret}`,
      events,
    });
  }

  if (method === 'POST' && route === 'webhooks/rotate') {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const kind = parsed.data.kind === 'analytics' ? 'analytics' : 'leads';
    const secret = await rotateWebhookSecret(db, tid, kind);
    return jsonResponse(request, 200, { ok: true, kind, secret });
  }

  if (method === 'POST' && route === 'webhooks/test') {
    const tenant = await getTenant(db, tid);
    const eventId = `test_${generateToken(8)}`;
    const payload = {
      name: 'Jordan Blake (Webhook Test)',
      email: 'jordan.blake@example.com',
      phone: '+1 (310) 555-0192',
      company: 'Pacific Coast Remodeling',
      message: 'Simulated HMAC-SHA256 signed webhook test inside Cloudflare D1.',
      interest: 'Yelp + AI Speed-to-Lead',
      source: 'webhook',
      deal_value: 4500,
      utm_source: 'yelp',
      utm_medium: 'cpc',
      utm_campaign: 'la_home_services_q4',
      ai_summary: 'High-intent remodeling lead requesting Yelp Advertising Partner + AI Speed-to-Lead setup.',
    };
    const raw = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await computeWebhookSignature(tenant.webhook_secret, ts, eventId, raw);
    const check = await verifyWebhookRequest(tenant.webhook_secret, ts, eventId, sig, raw);
    if (!check.ok) return jsonResponse(request, 500, { ok: false, error: 'Self-test failed.' });
    await registerWebhookEventAtomic(db, tid, eventId, 'leads_test', getClientIp(request), payload.name);
    const lead = await createLead(db, tid, payload);
    return jsonResponse(request, 201, { ok: true, event_id: eventId, lead });
  }

  // Copilot & Hybrid Voice
  if (method === 'POST' && route === 'copilot/chat') {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const q = String(parsed.data.question || '').trim();
    if (!q) return jsonResponse(request, 400, { ok: false, error: 'Question is required.' });
    if (q.length > 800) return jsonResponse(request, 400, { ok: false, error: 'Question too long.' });
    const result = await askCrmCopilot(db, tid, q, parsed.data);
    return jsonResponse(request, 200, { ok: true, ...result });
  }

  if (method === 'POST' && route === 'copilot/resolve') {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const { kind, query } = parsed.data;
    if (!['lead', 'rep'].includes(kind) || typeof query !== 'string' || !query.trim() || query.length > 254) {
      return jsonResponse(request, 400, { ok: false, error: 'Invalid contact lookup.' });
    }
    const result = await resolveContact(db, tid, kind, query);
    return jsonResponse(request, 200, { ok: true, ...result });
  }

  if (method === 'POST' && route === 'copilot/transcribe') {
    const audioBuf = await request.arrayBuffer();
    if (!audioBuf.byteLength || audioBuf.byteLength > 5_000_000) {
      return jsonResponse(request, 400, { ok: false, error: 'Invalid audio payload.' });
    }
    const ctype = (request.headers.get('content-type') || 'audio/webm').split(';')[0].trim();
    const res = await transcribeAudioCloudflare(db, env, tid, audioBuf, ctype);
    return jsonResponse(request, 200, res);
  }

  if (method === 'POST' && route === 'copilot/speak') {
    const parsed = await readJson(request);
    if (parsed.error) return jsonResponse(request, parsed.status, { ok: false, error: parsed.error });
    const mp3 = await synthesizeSpeechCloudflare(db, env, tid, parsed.data.text || '');
    if (!mp3) return jsonResponse(request, 200, { ok: false, mode: 'browser_fallback', fallback: 'browser' });
    return new Response(mp3, {
      status: 200,
      headers: {
        'Content-Type': 'audio/mpeg',
        'X-Swift-Voice-Mode': 'openai_tts',
        ...buildSecurityHeaders(request),
      },
    });
  }

  // Demo seed
  if (method === 'POST' && route === 'demo/seed') {
    const samples = [
      {
        name: 'Elena Vance',
        email: 'elena@vanceroofing.com',
        phone: '+1 (818) 555-0142',
        company: 'Vance Roofing Co.',
        interest: 'Yelp + AI Speed-to-Lead',
        source: 'ai_chat',
        status: 'qualified',
        priority: 'hot',
        deal_value: 5500,
        city: 'Burbank, CA',
        website: 'https://vanceroofing.com',
        utm_source: 'yelp',
        utm_medium: 'cpc',
        utm_campaign: 'socal_roofing_partner',
        message: 'Looking to combine Yelp Advertising Partner with 24/7 AI lead response.',
        ai_summary: 'Qualified Burbank roofing contractor spending $4k/mo on Yelp; wants instant AI SMS/chat qualification.',
      },
      {
        name: 'Marcus Chen',
        email: 'mchen@apexkitchens.io',
        phone: '+1 (310) 555-0188',
        company: 'Apex Kitchen & Bath',
        interest: 'AI Growth Audit + Discovery Call',
        source: 'ai_audit',
        status: 'proposal',
        priority: 'hot',
        deal_value: 7200,
        city: 'Los Angeles, CA',
        website: 'https://apexkitchens.io',
        utm_source: 'google',
        utm_medium: 'cpc',
        utm_campaign: 'la_remodeling_ppc',
        message: 'AI Audit Score 68/100. Wants landing page overhaul + Google PPC + 24/7 AI assistant.',
        ai_summary: 'High-ticket remodeling firm in LA. Audit flagged slow mobile page and zero instant lead follow-up.',
      },
      {
        name: 'Sofia Morales',
        email: 'sofia@luminaesthetics.com',
        phone: '+1 (424) 555-0133',
        company: 'Lumina MedSpa',
        interest: 'Meta Ads & Lead Generation',
        source: 'contact_form',
        status: 'new',
        priority: 'warm',
        deal_value: 3800,
        city: 'Santa Monica, CA',
        utm_source: 'meta',
        utm_medium: 'paid_social',
        utm_campaign: 'medspa_growth_q4',
        message: 'Interested in Meta Ads + automated booking reminders for new patients.',
        ai_summary: 'Santa Monica MedSpa inquiring about Meta lead generation and AI follow-up.',
      },
      {
        name: 'David Kowalski',
        email: 'david@sunlinepavers.com',
        phone: '+1 (626) 555-0164',
        company: 'Sunline Pavers & Hardscape',
        interest: 'Google PPC & Conversion Landing Pages',
        source: 'contact_form',
        status: 'won',
        priority: 'hot',
        deal_value: 6400,
        city: 'Pasadena, CA',
        utm_source: 'google',
        utm_medium: 'organic',
        utm_campaign: 'brand_search',
        message: 'Signed 6-month retainer for Astro landings + Google PPC + Yelp.',
        ai_summary: 'Closed-won hardscape client on full-funnel performance + AI Speed-to-Lead package.',
      },
    ];
    const created = [];
    for (const s of samples) created.push(await createLead(db, tid, s));
    await createTask(db, tid, {
      lead_id: created[0].id,
      title: 'Send Yelp + AI Speed-to-Lead proposal to Vance Roofing',
      due_date: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      assignee: session.full_name || session.username,
    });
    for (const v of [
      { visitor_id: 'v101', session_id: 's101', page_path: '/', referrer_domain: 'google.com', utm_source: 'google', utm_campaign: 'la_remodeling_ppc', dwell_seconds: 148, scroll_depth: 92, event_name: 'pageview', device_type: 'desktop', browser: 'Chrome', os: 'Windows', country: 'US', city: 'Los Angeles' },
      { visitor_id: 'v101', session_id: 's101', page_path: '/', referrer_domain: 'google.com', utm_source: 'google', utm_campaign: 'la_remodeling_ppc', dwell_seconds: 148, scroll_depth: 92, event_name: 'ai_audit_submit', cta_label: 'Generate Free AI Audit', device_type: 'desktop', browser: 'Chrome', os: 'Windows', country: 'US', city: 'Los Angeles' },
      { visitor_id: 'v102', session_id: 's102', page_path: '/', referrer_domain: 'yelp.com', utm_source: 'yelp', utm_campaign: 'socal_roofing_partner', dwell_seconds: 215, scroll_depth: 100, event_name: 'pageview', device_type: 'mobile', browser: 'Safari', os: 'iOS', country: 'US', city: 'Burbank' },
      { visitor_id: 'v103', session_id: 's103', page_path: '/', referrer_domain: 'instagram.com', utm_source: 'meta', utm_campaign: 'medspa_growth_q4', dwell_seconds: 84, scroll_depth: 68, event_name: 'pageview', device_type: 'mobile', browser: 'Chrome', os: 'Android', country: 'US', city: 'Santa Monica' },
    ]) {
      await recordVisit(db, tid, v);
    }
    return jsonResponse(request, 201, { ok: true, created_leads: created.length });
  }

  return jsonResponse(request, 404, { ok: false, error: 'CRM endpoint not found.' });
}
