/**
 * Internal CRM-only Support & Hybrid Voice Copilot for Cloudflare Pages + D1.
 */

import {
  getCrmAnalytics,
  getWebAnalytics,
  listLeads,
  listSalesReps,
  recordAiTokens,
  reserveAiQuota,
  VALID_LEAD_STATUSES,
  VALID_PRIORITIES,
  VALID_SOURCES,
} from './_crm_db.js';
import { sanitizeEnum, sanitizeText } from './_crm_security.js';
import { getEnv } from './_shared.js';

const VALID_TABS = ['agent', 'overview', 'leads', 'pipeline', 'team', 'crm-analytics', 'web-analytics', 'webhooks', 'tasks', ''];
const VALID_ACTION_TYPES = ['create_task', 'update_lead_status', 'filter_leads'];

const CRM_USER_MANUAL = `
Swift CRM User Guide:
- Agente Swift tab (default): Ask about your leads, metrics, site visits, or how to use the CRM by text or voice.
- Overview tab: Executive KPIs (total leads, new/uncontacted, qualified, won, conversion rate, pipeline value, 30-day web visits, average dwell time) and recent activity.
- Leads & Contacts tab: Search by name/email/phone/company/UTM, filter by status/source/priority, click any row to open the Full Detail Drawer (contact details, message, AI summary, UTMs, IP, User-Agent, notes, tasks), add manual leads, or click Export CSV / Export JSON.
- Pipeline tab: Visual Kanban board with default core columns (New, Qualified, Won, Lost) plus toggleable modules (Contacted, Proposal, Deal Value, Priority, Source/UTM).
- CRM Analytics tab: Conversion funnel, leads by source (contact_form, ai_chat, ai_audit, webhook, manual), top interests, UTM campaign performance, and daily lead trends.
- Web Analytics tab: Site pageviews, unique visitors, average dwell time, scroll depth, traffic origins (referrer & UTM), device/browser/OS breakdown, country/city geo breakdown, top pages, CTA click events, and live recent visits.
- Webhooks & Integrations tab: Copy Lead Webhook URL & secret, copy Analytics Webhook URL & secret, rotate secrets securely (HMAC-SHA256 + timestamp + event-id anti-replay), run a 1-click Test Webhook, and inspect the Webhook Event Log.
- Tasks tab: Track open and completed follow-up reminders linked to leads.
`.trim();

function validateAction(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = sanitizeEnum(raw.type || '', VALID_ACTION_TYPES, '');
  if (!type) return null;
  if (type === 'create_task') {
    const title = sanitizeText(raw.title || '', 180);
    if (!title) return null;
    const due = /^\d{4}-\d{2}-\d{2}$/.test(String(raw.due_date || '')) ? String(raw.due_date) : '';
    return {
      type: 'create_task',
      title,
      lead_name: sanitizeText(raw.lead_name || '', 120),
      due_date: due,
    };
  }
  if (type === 'update_lead_status') {
    const lead_name = sanitizeText(raw.lead_name || '', 120);
    const status = sanitizeEnum(String(raw.status || '').toLowerCase(), VALID_LEAD_STATUSES, '');
    if (!lead_name || !status) return null;
    return { type: 'update_lead_status', lead_name, status };
  }
  if (type === 'filter_leads') {
    const status = sanitizeEnum(String(raw.status || '').toLowerCase(), [...VALID_LEAD_STATUSES, ''], '');
    const priority = sanitizeEnum(String(raw.priority || '').toLowerCase(), [...VALID_PRIORITIES, ''], '');
    const source = sanitizeEnum(String(raw.source || '').toLowerCase(), [...VALID_SOURCES, ''], '');
    const search = sanitizeText(raw.search || '', 100);
    if (!status && !priority && !source && !search) return null;
    return { type: 'filter_leads', status, priority, source, search };
  }
  return null;
}

export function validateCopilotResponse(raw) {
  const reply =
    sanitizeText(raw?.reply || '', 1600) ||
    'I can help you inspect your CRM leads, pipeline, analytics, webhooks, or guide you through any tab.';
  const suggestedTab = sanitizeEnum(raw?.suggestedTab || '', VALID_TABS, '');
  const suggestedPrompts = Array.isArray(raw?.suggestedPrompts)
    ? raw.suggestedPrompts
        .slice(0, 3)
        .map((s) => sanitizeText(s, 80))
        .filter(Boolean)
    : [];
  const action = validateAction(raw?.action);
  return { reply, suggestedTab, suggestedPrompts, action };
}

function detectFallbackAction(question) {
  const q = String(question || '').trim();
  const isEs = /\b(crear|crea|agrega|agregar|tarea|mover|pasar|pasa|cambiar|cambia|filtrar|filtra|mostrar|muestra|ver|calientes|tibios|frios|fríos|nuevos|calificados|ganados|perdidos|propuesta|contactados?)\b/i.test(q);

  // Create task: "crear tarea: llamar a Elena" / "create task call Elena"
  const taskMatch = q.match(/^(?:crea(?:r)?|agrega(?:r)?|add|create)\s+(?:una\s+|a\s+)?(?:tarea|task|recordatorio|reminder)[:\s]+(.+)$/i);
  if (taskMatch) {
    const title = sanitizeText(taskMatch[1].replace(/[.?!]+$/, ''), 180);
    const forMatch = title.match(/\b(?:para|a|for|to)\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+(?:\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+)?)/);
    if (title) {
      return {
        reply: isEs ? `Listo, creando la tarea: "${title}".` : `Got it, creating task: "${title}".`,
        suggestedTab: 'tasks',
        suggestedPrompts: [],
        action: { type: 'create_task', title, lead_name: forMatch?.[1] || '', due_date: '' },
      };
    }
  }

  // Update lead status: "pasar a Elena a calificado" / "move Elena to qualified"
  const stageMap = {
    new: 'new', nuevo: 'new', nueva: 'new',
    contacted: 'contacted', contactado: 'contacted', contactada: 'contacted',
    qualified: 'qualified', calificado: 'qualified', calificada: 'qualified',
    proposal: 'proposal', propuesta: 'proposal',
    won: 'won', ganado: 'won', ganada: 'won',
    lost: 'lost', perdido: 'lost', perdida: 'lost',
  };
  const moveMatch = q.match(/^(?:mover|mueve|pasar|pasa|cambiar|cambia|move|update|set)\s+(?:al?\s+|el\s+|la\s+|lead\s+|contacto\s+)?(.+?)\s+(?:a|to|como|as)\s+(new|nuevo|nueva|contacted|contactado|contactada|qualified|calificado|calificada|proposal|propuesta|won|ganado|ganada|lost|perdido|perdida)\b/i);
  if (moveMatch) {
    const name = sanitizeText(moveMatch[1].replace(/["“”]/g, ''), 120);
    const status = stageMap[moveMatch[2].toLowerCase()];
    if (name && status) {
      return {
        reply: isEs ? `Buscando a ${name} para actualizar su etapa.` : `Looking up ${name} to update the stage.`,
        suggestedTab: 'leads',
        suggestedPrompts: [],
        action: { type: 'update_lead_status', lead_name: name, status },
      };
    }
  }

  // Filter leads: "filtrar leads calientes" / "filter hot leads" / "show overdue"
  if (/^(?:filtrar|filtra|filter|mostrar|muestra|show)\s+(?:solo\s+|only\s+)?(?:leads?|contactos?|contacts?)/i.test(q)) {
    let priority = '';
    let status = '';
    if (/\b(hot|calientes?)\b/i.test(q)) priority = 'hot';
    else if (/\b(warm|tibios?)\b/i.test(q)) priority = 'warm';
    else if (/\b(cold|fr[ií]os?)\b/i.test(q)) priority = 'cold';
    if (/\b(new|nuevos?)\b/i.test(q)) status = 'new';
    else if (/\b(contacted|contactados?)\b/i.test(q)) status = 'contacted';
    else if (/\b(qualified|calificados?)\b/i.test(q)) status = 'qualified';
    else if (/\b(proposal|propuesta)\b/i.test(q)) status = 'proposal';
    else if (/\b(won|ganados?)\b/i.test(q)) status = 'won';
    else if (/\b(lost|perdidos?)\b/i.test(q)) status = 'lost';
    if (priority || status) {
      return {
        reply: isEs ? 'Aplicando filtro en Leads y Contactos.' : 'Applying filter in Leads & Contacts.',
        suggestedTab: 'leads',
        suggestedPrompts: [],
        action: { type: 'filter_leads', status, priority, source: '', search: '' },
      };
    }
  }

  return null;
}

export async function draftFirstResponse(db, env, tenantId, lead, channel = 'email', lang = 'en') {
  const ch = channel === 'sms' ? 'sms' : 'email';
  const isEs = lang === 'es';
  const firstName = sanitizeText(String(lead?.name || '').split(/\s+/)[0] || (isEs ? 'Hola' : 'there'), 60);
  const company = sanitizeText(lead?.company || '', 100);
  const interest = sanitizeText(lead?.interest || (isEs ? 'crecimiento digital' : 'digital growth'), 120);
  const contextText = sanitizeText([lead?.message, lead?.ai_summary].filter(Boolean).join('\n'), 800);

  const fallbackDraft = () => {
    if (ch === 'sms') {
      return {
        channel: 'sms',
        subject: '',
        body: isEs
          ? `Hola ${firstName}, soy de Swift Ad Solutions. Recibimos tu consulta sobre ${interest}${company ? ` para ${company}` : ''}. ¿Tenés 10 minutos hoy o mañana para una llamada rápida?`
          : `Hi ${firstName}, this is Swift Ad Solutions. Thanks for reaching out about ${interest}${company ? ` for ${company}` : ''}. Do you have 10 minutes today or tomorrow for a quick call?`,
        mode: 'local',
      };
    }
    return {
      channel: 'email',
      subject: isEs
        ? `Tu consulta en Swift Ad Solutions — ${interest}`
        : `Following up on your ${interest} inquiry — Swift Ad Solutions`,
      body: isEs
        ? `Hola ${firstName},\n\nGracias por comunicarte con Swift Ad Solutions${company ? ` desde ${company}` : ''}. Revisé tu interés en ${interest} y me encantaría mostrarte cómo podemos ayudarte a captar y convertir más clientes.\n\n¿Te viene bien una llamada breve de 15 minutos mañana o esta semana?\n\nSaludos,\nSwift Ad Solutions`
        : `Hi ${firstName},\n\nThanks for reaching out to Swift Ad Solutions${company ? ` from ${company}` : ''}. I reviewed your inquiry about ${interest} and would love to walk through how we can help you capture and convert more qualified leads.\n\nWould a quick 15-minute discovery call work tomorrow or later this week?\n\nBest,\nSwift Ad Solutions`,
      mode: 'local',
    };
  };

  const apiKey = getEnv(env, 'OPENAI_API_KEY');
  if (!apiKey) return fallbackDraft();

  const quota = await reserveAiQuota(db, tenantId, env);
  if (!quota.allowed) return { ...fallbackDraft(), mode: 'quota_fallback' };

  const model = getEnv(env, 'OPENAI_MODEL') || 'gpt-4o-mini';
  const prompt =
    `Write a concise, human, high-converting first-response ${ch.toUpperCase()} from Swift Ad Solutions in ${isEs ? 'Latin American Spanish (natural, warm, concise)' : 'US English'}.\n` +
    `RULES:\n` +
    `- Do NOT invent pricing, discounts, guarantees, or unverified results.\n` +
    `- For SMS: keep under 300 characters, no subject.\n` +
    `- For Email: short greeting, acknowledge their interest/message, 1 clear CTA to book a 15-min call, sign as Swift Ad Solutions.\n` +
    `- Return ONLY valid JSON: {"subject": string, "body": string}.\n\n` +
    `LEAD:\nName: ${sanitizeText(lead?.name || '', 120)}\nCompany: ${company}\nInterest: ${interest}\nSource: ${lead?.source || ''}\nScore: ${lead?.lead_score ?? 'n/a'}/100\nContext: ${contextText || 'None'}`;

  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.4,
        max_tokens: ch === 'sms' ? 140 : 320,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return fallbackDraft();
    const data = await res.json();
    if (data?.usage?.total_tokens) {
      await recordAiTokens(db, tenantId, data.usage.total_tokens);
    }
    const parsed = JSON.parse(data?.choices?.[0]?.message?.content || '{}');
    const body = sanitizeText(parsed?.body || '', 1600);
    if (!body) return fallbackDraft();
    return {
      channel: ch,
      subject: ch === 'sms' ? '' : sanitizeText(parsed?.subject || '', 160),
      body,
      mode: 'ai',
    };
  } catch {
    return fallbackDraft();
  }
}

async function buildSnapshot(db, tenantId) {
  const [crm, web, leads, salesReps] = await Promise.all([
    getCrmAnalytics(db, tenantId, 30),
    getWebAnalytics(db, tenantId, 30),
    listLeads(db, tenantId, { limit: 30 }),
    listSalesReps(db, tenantId),
  ]);

  return {
    sales_team: (salesReps || []).map((r) => ({
      name: r.name,
      shift: r.shift,
      hours_pt: `${r.shift_start}:00-${r.shift_end}:00`,
      phone: r.phone,
      active: r.active,
      on_shift_now: r.on_shift_now,
      assigned_leads: r.assigned_leads,
      call_clicks: r.call_clicks,
      leads_called: r.leads_called,
      last_click_at: r.last_click_at,
    })),
    crm_kpis: {
      total_leads: crm.total_leads,
      new_leads: crm.new_leads,
      overdue_uncontacted: crm.overdue_count,
      avg_lead_score: crm.avg_score,
      qualified_leads: crm.qualified_leads,
      won_leads: crm.won_leads,
      conversion_rate_pct: crm.conversion_rate,
      pipeline_value_usd: crm.pipeline_value,
      won_value_usd: crm.won_value,
      open_tasks: crm.open_tasks,
      by_source: crm.by_source,
    },
    recent_leads: (leads || []).map((l) => ({
      name: l.name,
      company: l.company,
      email: l.email,
      phone: l.phone,
      status: l.status,
      priority: l.priority,
      lead_score: l.lead_score,
      is_overdue: l.is_overdue,
      assigned_to: l.assigned_to || '',
      call_clicks: l.call_clicks || 0,
      source: l.source,
      interest: l.interest,
      deal_value: l.deal_value,
      created_at: l.created_at,
    })),
    web_analytics_30d: {
      pageviews: web.pageviews,
      unique_visitors: web.unique_visitors,
      avg_dwell_seconds: web.avg_dwell_seconds,
      avg_scroll_depth_pct: web.avg_scroll_depth,
      top_origins: (web.by_origin || []).slice(0, 6),
      devices: web.by_device,
      top_locations: (web.by_location || []).slice(0, 5),
      cta_events: (web.cta_events || []).slice(0, 6),
    },
  };
}

function deterministicReply(question, snapshot) {
  const q = String(question || '').toLowerCase();
  const isEs = /\b(hola|cuantos|cuántos|leads|contactos|exportar|webhook|visitas|trafico|tráfico|permanencia|guia|guía|como|cómo|resumen|tareas|pipeline|origen|ayuda)\b/.test(q);
  const kpis = snapshot.crm_kpis;
  const web = snapshot.web_analytics_30d;

  if (/export|csv|excel|descargar/.test(q)) {
    return {
      reply: isEs
        ? "Para exportar contactos, abrí la pestaña 'Leads & Contacts', aplicá los filtros que quieras y hacé clic en 'Export CSV' o 'Export JSON'."
        : "To export contacts, open 'Leads & Contacts', apply any filters you want, and click 'Export CSV' or 'Export JSON'.",
      suggestedTab: 'leads',
      suggestedPrompts: isEs ? ['Resumen de leads actuales', '¿Cómo genero un webhook?'] : ['Give me a leads summary', 'How do I set up a webhook?'],
    };
  }

  if (/webhook|conectar|integrar|clave|secret|cloudflare/.test(q)) {
    return {
      reply: isEs
        ? "En la pestaña 'Webhooks & Integrations' tenés tus URLs firmadas con HMAC-SHA256 para Leads y Web Analytics, botón para rotar secretos y prueba en 1 clic."
        : "Open 'Webhooks & Integrations' to copy your HMAC-SHA256 signed Leads and Web Analytics URLs, rotate secrets, and run a 1-click test webhook.",
      suggestedTab: 'webhooks',
      suggestedPrompts: isEs ? ['Ver analíticas web', 'Mostrar leads calientes'] : ['Show web analytics', 'Show hot leads'],
    };
  }

  if (/visita|visit|traffic|tráfico|trafico|permanencia|dwell|scroll|origen|origin/.test(q)) {
    const topOrig = (web.top_origins || []).slice(0, 3).map((o) => `${o.origin} (${o.visits})`).join(', ') || (isEs ? 'sin datos aún' : 'no data yet');
    return {
      reply: isEs
        ? `En los últimos 30 días registrás ${web.pageviews} vistas de página y ${web.unique_visitors} visitantes únicos, con ${web.avg_dwell_seconds}s de permanencia promedio y ${web.avg_scroll_depth_pct}% de scroll. Principales orígenes: ${topOrig}.`
        : `Over the last 30 days, your site recorded ${web.pageviews} pageviews and ${web.unique_visitors} unique visitors, averaging ${web.avg_dwell_seconds}s dwell time and ${web.avg_scroll_depth_pct}% scroll depth. Top origins: ${topOrig}.`,
      suggestedTab: 'web-analytics',
      suggestedPrompts: isEs ? ['Resumen ejecutivo del CRM', 'Leads pendientes'] : ['Executive CRM briefing', 'Open tasks'],
    };
  }

  if (/hot|caliente|nuevo|new|lead|contacto|pipeline/.test(q)) {
    return {
      reply: isEs
        ? `Tenés ${kpis.total_leads} leads (${kpis.new_leads} nuevos, ${kpis.qualified_leads} calificados, ${kpis.won_leads} ganados) con un pipeline activo de USD $${Math.round(kpis.pipeline_value_usd).toLocaleString('en-US')}.`
        : `You have ${kpis.total_leads} leads (${kpis.new_leads} new, ${kpis.qualified_leads} qualified, ${kpis.won_leads} won) with $${Math.round(kpis.pipeline_value_usd).toLocaleString('en-US')} in active pipeline.`,
      suggestedTab: 'leads',
      suggestedPrompts: isEs ? ['¿Cómo exporto contactos?', 'Ver analíticas de visitas'] : ['How do I export contacts?', 'Summarize site visits'],
    };
  }

  return {
    reply: isEs
      ? `Resumen del Swift Mini-CRM: ${kpis.total_leads} leads (${kpis.new_leads} nuevos, conversión ${kpis.conversion_rate_pct}%), pipeline de USD $${Math.round(kpis.pipeline_value_usd).toLocaleString('en-US')}, ${kpis.open_tasks} tareas abiertas y ${web.pageviews} visitas web en 30 días.`
      : `Swift Mini-CRM Briefing: ${kpis.total_leads} leads (${kpis.new_leads} new, ${kpis.conversion_rate_pct}% conversion), $${Math.round(kpis.pipeline_value_usd).toLocaleString('en-US')} active pipeline, ${kpis.open_tasks} open tasks, and ${web.pageviews} site pageviews in 30 days.`,
    suggestedTab: 'overview',
    suggestedPrompts: isEs
      ? ['¿Cuáles son los leads más calientes?', 'Resumen de visitas al sitio', 'Guía: ¿cómo conecto un webhook?']
      : ['Which leads are hottest right now?', 'Summarize website traffic', 'Guide: how do I connect a webhook?'],
  };
}

// Contact lookups run entirely in D1, even when the external model is available.
async function contactAnswer(db, tenantId, question) {
  const es = /[¿áéíóúñ]|\b(busca|contacto|datos|calientes?|nombre|estado|correo|empresa|de|del|quiero|ver)\b/i.test(question);
  const quoted = question.match(/["“]([^"”]+)["”]/)?.[1];
  const phrase = question.match(/(?:\b(?:busca|buscá|buscar|find|lookup|search(?: for)?|look up|mostrame|muéstrame|show me)\s+(?:al? |el |the )?(?:(?:lead|contacto|contact) )?|\b(?:lead|contacto|contact|cliente|empresa|company|phone|email|correo|teléfono|telefono|ficha|estado|status|datos|información|info|details)(?:\s+(?:de|del|of|for|on))?[:\s]+)(.+)$/i)?.[1];
  const email = question.match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i)?.[0];
  const phone = question.match(/\+?\d[\d(). -]{5,}\d/)?.[0];
  const lookup = (quoted || email || phone || phrase || '').replace(/[.?!]+$/, '').trim();
  const hot = /\b(hot(?:test)?|calientes?)\b/i.test(question) && !/\b(count|how many|cu[aá]ntos)\b/i.test(question);
  let rows;
  if (hot) {
    rows = await listLeads(db, tenantId, { priority: 'hot', limit: 5 });
  } else if (lookup) {
    rows = await listLeads(db, tenantId, { identity: lookup, limit: 5 });
  } else {
    return null;
  }
  const stages = { new: 'nuevo', contacted: 'contactado', qualified: 'calificado', proposal: 'propuesta', won: 'ganado', lost: 'perdido' };
  const lines = rows.map(row => [
    row.name, row.company, es ? stages[row.status] : row.status,
    row.deal_value ? 'USD ' + row.deal_value : '',
    /\b(email|correo|datos|details)\b/i.test(question) ? row.email : '',
    /\b(phone|tel[eé]fono|datos|details)\b/i.test(question) ? row.phone : '',
  ].filter(Boolean).join(' · '));
  return {
    mode: 'lookup', suggestedTab: 'leads', suggestedPrompts: [],
    reply: lines.length ? lines.join('\n') : (es ? 'No encontré contactos que coincidan.' : 'No matching contacts found.'),
  };
}

export async function askCrmCopilot(db, env, tenantId, question, history = []) {
  const cleanQ = sanitizeText(question, 800);
  const directAction = detectFallbackAction(cleanQ);
  if (directAction) return { ...validateCopilotResponse(directAction), mode: 'action' };
  const direct = await contactAnswer(db, tenantId, cleanQ);
  if (direct) return direct;
  const snapshot = await buildSnapshot(db, tenantId);
  const apiKey = getEnv(env, 'OPENAI_API_KEY');
  const model = getEnv(env, 'OPENAI_MODEL') || 'gpt-4o-mini';

  if (!apiKey) {
    return { ...validateCopilotResponse(deterministicReply(cleanQ, snapshot)), mode: 'local' };
  }

  const quota = await reserveAiQuota(db, tenantId, env);
  if (!quota.allowed) {
    return {
      ...validateCopilotResponse(deterministicReply(cleanQ, snapshot)),
      mode: 'quota_fallback',
      quota_notice: quota.reason,
    };
  }

  const systemPrompt =
    'You are Agente Swift, the internal AI mascot and voice guide inside Swift CRM.\n' +
    'STRICT RULES:\n' +
    '1. Answer ONLY using the live CRM data snapshot and the Swift CRM User Guide below.\n' +
    '2. If the user asks about anything unrelated to this CRM, its leads, its analytics, or how to use the CRM, politely refuse and state you only answer questions about Swift CRM.\n' +
    '3. Use recent_leads inside LIVE CRM SNAPSHOT to directly list real contacts, scores (0-100), and overdue alerts (>1h uncontacted). For searching beyond the latest 30, suggest typing "Find" (English) or "Buscar" (Spanish) followed by name or email. Never fabricate contacts or numbers.\n' +
    '4. You may include an optional safe "action" when the user explicitly asks to perform one of these 3 CRM actions (NEVER delete):\n' +
    '   - {"type":"create_task","title":"...","lead_name":"optional","due_date":"YYYY-MM-DD optional"}\n' +
    '   - {"type":"update_lead_status","lead_name":"exact or partial name","status":"new|contacted|qualified|proposal|won|lost"}\n' +
    '   - {"type":"filter_leads","status":"optional","priority":"hot|warm|cold optional","source":"optional","search":"optional"}\n' +
    '   Otherwise set "action": null.\n' +
    '5. Match the user language (Spanish or English). Keep replies concise and voice-friendly (2-5 sentences).\n' +
    '6. Return ONLY valid JSON: {"reply": string, "suggestedTab": one of ["overview","leads","pipeline","team","crm-analytics","web-analytics","webhooks","tasks",""], "suggestedPrompts": [up to 3 short strings], "action": object | null}.\n\n' +
    `${CRM_USER_MANUAL}\n\nLIVE CRM SNAPSHOT:\n${JSON.stringify(snapshot)}`;

  const messages = [{ role: 'system', content: systemPrompt }];
  for (const turn of (Array.isArray(history) ? history : []).slice(-6)) {
    const content = sanitizeText(turn?.content || '', 500);
    if ((turn?.role === 'user' || turn?.role === 'assistant') && content) {
      messages.push({ role: turn.role, content });
    }
  }
  messages.push({ role: 'user', content: cleanQ });

  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.25,
        max_tokens: 420,
        response_format: { type: 'json_object' },
      }),
      signal: AbortSignal.timeout(18000),
    });
    if (!res.ok) throw new Error('OpenAI error');
    const data = await res.json();
    if (data?.usage?.total_tokens) {
      await recordAiTokens(db, tenantId, data.usage.total_tokens);
    }
    const parsed = JSON.parse(data?.choices?.[0]?.message?.content || '{}');
    return { ...validateCopilotResponse(parsed), mode: 'gpt' };
  } catch {
    return { ...validateCopilotResponse(deterministicReply(cleanQ, snapshot)), mode: 'fallback' };
  }
}

export async function transcribeAudioCloudflare(db, env, tenantId, audioBlob, contentType = 'audio/webm') {
  const apiKey = getEnv(env, 'OPENAI_API_KEY');
  if (!apiKey) return { ok: false, error: 'Use browser speech recognition.', mode: 'browser_fallback' };
  const quota = await reserveAiQuota(db, tenantId, env);
  if (!quota.allowed) return { ok: false, error: quota.reason, mode: 'quota_exceeded' };

  const ext = contentType.includes('wav') ? 'wav' : contentType.includes('mp4') ? 'mp4' : 'webm';
  const form = new FormData();
  form.append('model', 'whisper-1');
  form.append('file', new Blob([audioBlob], { type: contentType }), `voice.${ext}`);

  try {
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return { ok: false, error: 'Transcription unavailable.', mode: 'error' };
    const data = await res.json();
    const text = sanitizeText(data?.text || '', 800);
    return text ? { ok: true, text, mode: 'openai_whisper' } : { ok: false, error: 'No speech detected.', mode: 'empty' };
  } catch {
    return { ok: false, error: 'Transcription unavailable.', mode: 'error' };
  }
}

export async function synthesizeSpeechCloudflare(db, env, tenantId, text) {
  const apiKey = getEnv(env, 'OPENAI_API_KEY');
  if (!apiKey) return null;
  const clean = sanitizeText(text, 900);
  if (!clean) return null;
  const quota = await reserveAiQuota(db, tenantId, env);
  if (!quota.allowed) return null;

  const ttsModel = getEnv(env, 'OPENAI_TTS_MODEL') || 'gpt-4o-mini-tts';
  const voice = getEnv(env, 'OPENAI_TTS_VOICE') || 'alloy';

  try {
    const res = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: ttsModel, voice, input: clean, response_format: 'mp3' }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return null;
    return await res.arrayBuffer();
  } catch {
    return null;
  }
}
