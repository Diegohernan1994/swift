import { getClientIp, getEnv } from './env';

export type LeadSource = 'contact_form' | 'ai_concierge' | 'ai_audit';

export interface LeadInput {
  name: string;
  email: string;
  phone?: string;
  company?: string;
  message?: string;
  interest?: string;
  source: LeadSource;
  url?: string;
  title?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_content?: string;
  utm_term?: string;
  ai_summary?: string;
  ai_qualification?: Record<string, unknown>;
}

export interface LeadDeliveryResult {
  delivered: boolean;
  mode: 'webhook' | 'unconfigured';
  status?: number;
}

export async function deliverLead(
  request: Request,
  locals: unknown,
  lead: LeadInput
): Promise<LeadDeliveryResult> {
  const webhookUrl = getEnv(locals, 'LEAD_WEBHOOK_URL');
  const webhookSecret = getEnv(locals, 'LEAD_WEBHOOK_SECRET');

  const now = new Date();
  let ptDateTime = now.toISOString();
  try {
    ptDateTime =
      now.toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }) + ' (PT)';
  } catch {
    // Fallback to ISO if Intl timezone data is unavailable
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
    Title: (lead.title || 'Digital Marketing Agency | Swift Consulting & Marketing').trim(),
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

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (webhookSecret) {
    headers['X-Swift-Webhook-Secret'] = webhookSecret;
  }

  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });

  return {
    delivered: response.ok,
    mode: 'webhook',
    status: response.status,
  };
}
