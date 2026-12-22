/**
 * Internal CRM-only Support & Hybrid Voice Copilot for Cloudflare Pages + D1.
 */

import { getCrmAnalytics, getWebAnalytics, listLeads, recordAiTokens, reserveAiQuota } from './_crm_db.js';
import { sanitizeEnum, sanitizeText } from './_crm_security.js';
import { getEnv } from './_shared.js';

const VALID_TABS = ['agent', 'overview', 'leads', 'pipeline', 'crm-analytics', 'web-analytics', 'webhooks', 'tasks', ''];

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
  return { reply, suggestedTab, suggestedPrompts };
}

async function buildSnapshot(db, tenantId) {
  const [crm, web, leads] = await Promise.all([
    getCrmAnalytics(db, tenantId, 30),
    getWebAnalytics(db, tenantId, 30),
    listLeads(db, tenantId, { limit: 30 }),
  ]);

  return {
    crm_kpis: {
      total_leads: crm.total_leads,
      new_leads: crm.new_leads,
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
    '3. Use recent_leads inside LIVE CRM SNAPSHOT to directly list real contacts when asked (e.g. "what contacts do we have?" / "¿qué contactos tenemos?" / hottest leads). For searching beyond the latest 30, suggest typing "Find" (in English) or "Buscar" (in Spanish) followed by the name or email. Never fabricate contacts or numbers.\n' +
    '4. Match the user language (Spanish or English). Keep replies concise and voice-friendly (2-5 sentences).\n' +
    '5. Return ONLY valid JSON: {"reply": string, "suggestedTab": one of ["overview","leads","pipeline","crm-analytics","web-analytics","webhooks","tasks",""], "suggestedPrompts": [up to 3 short strings]}.\n\n' +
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
