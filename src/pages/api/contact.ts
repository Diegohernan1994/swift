import type { APIRoute } from 'astro';
import { getClientIp } from '../../lib/env';
import { deliverLead } from '../../lib/leads';
import { checkRateLimit } from '../../lib/rateLimit';

export const prerender = false;

const limits = { name: 120, email: 254, phone: 40, company: 160, message: 4000 };
const maxBytes = 32768;

export const POST: APIRoute = async ({ request, locals }) => {
  const wantsJson = request.headers.get('accept')?.includes('application/json');

  function reply(status: number, message: string, extra: Record<string, unknown> = {}) {
    const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
    if (typeof extra.retryAfter === 'number') {
      headers['Retry-After'] = String(extra.retryAfter);
    }
    return wantsJson
      ? Response.json({ ok: status === 201, accepted: status === 201, message, ...extra }, { status, headers })
      : new Response(message, { status, headers });
  }

  const ip = getClientIp(request);
  const rate = checkRateLimit(`contact:${ip}`, 8, 10 * 60 * 1000);
  if (!rate.allowed) {
    return reply(429, 'Too many submissions. Please wait a moment and try again.', {
      retryAfter: rate.retryAfterSec,
    });
  }

  const contentType = request.headers.get('content-type') || '';
  const isForm = contentType.startsWith('application/x-www-form-urlencoded');
  const isJson = contentType.startsWith('application/json');
  if (!isForm && !isJson) {
    return reply(415, 'Please submit the contact form.');
  }

  const rawText = await request.text();
  if (!rawText || new TextEncoder().encode(rawText).length > maxBytes) {
    return reply(413, 'Check the length of your message.');
  }

  let raw: Record<string, string> = {};
  if (isJson) {
    try {
      const parsed = JSON.parse(rawText) as Record<string, unknown>;
      for (const [k, v] of Object.entries(parsed)) {
        raw[k] = typeof v === 'string' ? v : '';
      }
    } catch {
      return reply(400, 'Invalid JSON payload.');
    }
  } else {
    const params = new URLSearchParams(rawText);
    params.forEach((value, key) => {
      raw[key] = value;
    });
  }

  // Honeypot check: silently acknowledge obvious bots without forwarding or marking accepted
  if (raw._gotcha && raw._gotcha.trim().length > 0) {
    return wantsJson
      ? Response.json({ ok: true, accepted: false, message: 'Thank you!' }, { status: 200 })
      : new Response('Thank you!', { status: 200 });
  }

  const data: Record<string, string> = {};
  for (const [key, limit] of Object.entries(limits)) {
    const value = raw[key]?.trim();
    if (!value || value.length > limit) return reply(400, 'Please check all fields.');
    data[key] = value;
  }

  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email) ||
    !/^[0-9+(). -]+$/.test(data.phone) ||
    data.phone.replace(/\D/g, '').length < 6
  ) {
    return reply(400, 'Please check your email address and phone number.');
  }

  try {
    const result = await deliverLead(request, locals, {
      name: data.name,
      email: data.email,
      phone: data.phone,
      company: data.company,
      message: data.message,
      interest: raw.interest?.trim() || 'Discovery Call',
      source: 'contact_form',
      url: raw.url,
      title: raw.title,
      utm_source: raw.utm_source,
      utm_medium: raw.utm_medium,
      utm_campaign: raw.utm_campaign,
      utm_content: raw.utm_content,
      utm_term: raw.utm_term,
      ai_summary: raw.ai_summary || '',
    });

    if (result.mode === 'webhook' && !result.delivered) {
      return reply(502, 'We couldn’t deliver your message right now. Please try again.');
    }
  } catch {
    return reply(503, 'We couldn’t save your message. Please try again.');
  }

  return reply(201, 'Thank you! We’ve received your message.');
};
