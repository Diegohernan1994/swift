/**
 * Internal CRM-only Support & Hybrid Voice Copilot for Cloudflare Pages + D1.
 */

import { recordAiTokens, reserveAiQuota } from './_crm_db.js';
import { sanitizeText } from './_crm_security.js';
import { getEnv } from './_shared.js';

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
