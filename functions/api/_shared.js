import { createLead, ensureDefaultTenant, notifyLeadAssigned } from './_crm_db.js';

const buckets = new Map();

export function getClientIp(request) {
  return (
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

export function getEnv(env, key) {
  const val = env?.[key];
  return typeof val === 'string' && val.trim() ? val.trim() : '';
}

export function checkRateLimit(key, maxRequests, windowMs) {
  const now = Date.now();
  const existing = buckets.get(key);

  if (!existing || now >= existing.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    if (buckets.size > 2000) {
      for (const [k, v] of buckets) {
        if (now >= v.resetAt) buckets.delete(k);
      }
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  if (existing.count >= maxRequests) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }

  existing.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

export async function signWebhookHeaders(secret, rawBody) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const eventId = `ev_${timestamp}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-Swift-Timestamp': timestamp,
    'X-Swift-Event-Id': eventId,
  };

  if (secret) {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const data = encoder.encode(`${timestamp}.${eventId}.${rawBody}`);
    const sigBuf = await crypto.subtle.sign('HMAC', key, data);
    const hex = Array.from(new Uint8Array(sigBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    headers['X-Swift-Signature'] = `sha256=${hex}`;
    headers['X-Swift-Webhook-Secret'] = secret;
  }

  return headers;
}

export async function callOpenAI({
  apiKey,
  model = 'gpt-4o-mini',
  messages,
  temperature = 0.5,
  maxTokens = 600,
  jsonMode = false,
}) {
  const body = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
  };
  if (jsonMode) body.response_format = { type: 'json_object' };

  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(18000),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`OpenAI API error (${response.status}): ${errText.slice(0, 200)}`);
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error('OpenAI returned an empty response');
  return content;
}

export async function deliverLead(request, env, lead) {
  const webhookUrl = getEnv(env, 'LEAD_WEBHOOK_URL');
  const webhookSecret = getEnv(env, 'LEAD_WEBHOOK_SECRET');

  const now = new Date();
  let ptDateTime = now.toISOString();
  try {
    ptDateTime =
      now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }) + ' (PT)';
  } catch {
    // fallback to ISO
  }

  const payload = {
    name: lead.name.trim(),
    full_name: lead.name.trim(),
    email: lead.email.trim(),
    phone: (lead.phone || '').trim(),
    company: (lead.company || '').trim(),
    message: (lead.message || '').trim(),
    Interest: (lead.interest || 'General Inquiry').trim(),
    interest: (lead.interest || 'General Inquiry').trim(),
    source: lead.source,
    landing: 'swift-ad-solutions-home',
    Url: (lead.url || request.headers.get('referer') || 'https://swiftadsolutions.com/').trim(),
    Title: (lead.title || 'Digital Marketing & AI Growth Agency | Swift Ad Solutions').trim(),
    utm_source: lead.utm_source || '',
    utm_medium: lead.utm_medium || '',
    utm_campaign: lead.utm_campaign || '',
    utm_content: lead.utm_content || '',
    utm_term: lead.utm_term || '',
    ai_summary: lead.ai_summary || '',
    ai_qualification: lead.ai_qualification || null,
    submission_date_time: ptDateTime,
    submission_date_iso: now.toISOString(),
    client_ip: getClientIp(request),
    user_agent: request.headers.get('user-agent') || '',
  };

  // 1. Direct write into Cloudflare D1 when DB binding is present
  let savedToD1 = false;
  if (env?.DB) {
    try {
      await ensureDefaultTenant(env.DB, 'swift-main');
      const createdLead = await createLead(env.DB, 'swift-main', payload);
      savedToD1 = true;
      await notifyLeadAssigned(env.DB, env, 'swift-main', createdLead).catch(() => {});
    } catch {
      // Do not block external webhook if D1 tables aren't initialized yet
    }
  }

  if (!webhookUrl) {
    return { delivered: savedToD1, mode: savedToD1 ? 'd1' : 'unconfigured' };
  }

  const mode = savedToD1 ? 'd1+webhook' : 'webhook';
  let status = 0;
  try {
    const body = JSON.stringify(payload);
    const headers = await signWebhookHeaders(webhookSecret, body);
    // Retry only a signed notification with the same event ID, never the D1 insert.
    const attempts = savedToD1 && webhookSecret ? 2 : 1;
    for (let i = 0; i < attempts; i++) {
      try {
        const response = await fetch(webhookUrl, {
          method: 'POST', headers, body, signal: AbortSignal.timeout(5000),
        });
        status = response.status;
        if (response.ok) return { delivered: true, mode, status };
        if (status < 500) break;
      } catch {
        status = 0;
      }
    }
  } catch {
    status = 0;
  }
  console.warn('Lead notification failed', { status, savedToD1 });
  return { delivered: savedToD1, mode, status };
}
