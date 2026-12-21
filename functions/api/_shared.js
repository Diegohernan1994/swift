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

  if (!webhookUrl) {
    return { delivered: false, mode: 'unconfigured' };
  }

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (webhookSecret) headers['X-Swift-Webhook-Secret'] = webhookSecret;

  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });

  return { delivered: response.ok, mode: 'webhook', status: response.status };
}
