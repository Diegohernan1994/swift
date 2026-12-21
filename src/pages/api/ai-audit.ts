import type { APIRoute } from 'astro';
import { getClientIp, getEnv } from '../../lib/env';
import { callOpenAI } from '../../lib/openai';
import { checkRateLimit } from '../../lib/rateLimit';

export const prerender = false;

const MAX_BYTES = 8192;

interface SiteSnapshot {
  url: string;
  reachable: boolean;
  title?: string;
  description?: string;
  hasForm?: boolean;
  hasViewport?: boolean;
  hasChatHint?: boolean;
}

function isSafePublicUrl(rawUrl: string): URL | null {
  let candidate = rawUrl.trim();
  if (!candidate) return null;
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = 'https://' + candidate;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      !host.includes('.') ||
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      host.includes(':')
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function inspectPublicSite(rawUrl: string): Promise<SiteSnapshot | null> {
  const safeUrl = isSafePublicUrl(rawUrl);
  if (!safeUrl) return null;

  try {
    const res = await fetch(safeUrl.toString(), {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': 'SwiftGrowthAuditBot/1.0 (+https://swiftadsolutions.com)' },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return { url: safeUrl.toString(), reachable: false };
    const html = (await res.text()).slice(0, 60000);
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const descMatch = html.match(
      /<meta[^>]+name=["']description["'][^>]+content=["']([^"']{1,300})["']/i
    );
    return {
      url: safeUrl.toString(),
      reachable: true,
      title: titleMatch?.[1]?.replace(/\s+/g, ' ').trim().slice(0, 140) || '',
      description: descMatch?.[1]?.replace(/\s+/g, ' ').trim().slice(0, 240) || '',
      hasForm: /<form[\s>]/i.test(html),
      hasViewport: /name=["']viewport["']/i.test(html),
      hasChatHint: /(intercom|drift|tidio|hubspot|livechat|crisp|chatbot|concierge|widget)/i.test(html),
    };
  } catch {
    return { url: safeUrl.toString(), reachable: false };
  }
}

function buildDemoAudit(input: {
  businessType: string;
  city: string;
  channels: string;
  goal: string;
  site: SiteSnapshot | null;
}) {
  const { businessType, city, channels, site } = input;
  const siteNote = site?.reachable
    ? `Your site (${site.url}) loaded${site.title ? ` as "${site.title}"` : ''}${site.hasChatHint ? ', and shows a chat widget' : ', with no instant AI lead-qualification layer detected'}.`
    : 'A dedicated, fast-loading landing page paired with instant qualification is essential before scaling paid traffic.';

  return {
    score: site?.reachable ? 71 : 64,
    headline: `3 High-Leverage Growth Moves for ${businessType} in ${city}`,
    summary: `${siteNote} Based on your current mix (${channels || 'local search & referrals'}), tightening response speed and local ad intent will produce the fastest ROI.`,
    opportunities: [
      {
        area: 'Speed-to-Lead AI Qualification',
        finding: `Most ${businessType} prospects in ${city} contact 2–3 providers at once; waiting even 15 minutes drops close rates sharply.`,
        action: 'Deploy a 24/7 AI Concierge + instant SMS follow-up that qualifies project scope, ZIP code, and urgency in under 30 seconds.',
        impact: 'Higher lead-to-appointment rate without increasing ad spend',
      },
      {
        area: 'Hyperlocal Intent (Yelp + Google PPC)',
        finding: 'High-intent buyers comparing local options on Yelp and Google Search convert faster than cold social traffic alone.',
        action: `Pair Yelp Advertising Partner optimization with tightly targeted ${city} search campaigns and dedicated service landing pages.`,
        impact: 'Lower cost per qualified booked job',
      },
      {
        area: 'Conversion Tracking & Attribution',
        finding: 'Without end-to-end form, call, and AI chat attribution, ad budgets drift toward clicks that never close.',
        action: 'Connect landing forms, call tracking, and AI qualification summaries straight into your CRM with clean conversion events.',
        impact: 'Clear visibility into which campaigns drive real revenue',
      },
    ],
    recommendedServices: [
      'AI Speed-to-Lead System',
      'Yelp Advertising & Profile Optimization',
      'Google PPC & Conversion Landing Pages',
    ],
    nextStep: 'Bring this brief to a 15-minute Discovery Call and we will map your exact 90-day rollout.',
  };
}

export const POST: APIRoute = async ({ request, locals }) => {
  const ip = getClientIp(request);
  const rate = checkRateLimit(`ai-audit:${ip}`, 10, 15 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { ok: false, error: 'Audit limit reached for now. Please try again in a few minutes.' },
      { status: 429, headers: { 'Retry-After': String(rate.retryAfterSec), 'Cache-Control': 'no-store' } }
    );
  }

  const rawText = await request.text();
  if (!rawText || new TextEncoder().encode(rawText).length > MAX_BYTES) {
    return Response.json({ ok: false, error: 'Payload too large.' }, { status: 413 });
  }

  let body: {
    businessType?: string;
    city?: string;
    website?: string;
    channels?: string;
    goal?: string;
  };

  try {
    body = JSON.parse(rawText);
  } catch {
    return Response.json({ ok: false, error: 'Invalid JSON.' }, { status: 400 });
  }

  const businessType = (body.businessType || '').trim().slice(0, 120);
  const city = (body.city || '').trim().slice(0, 120);
  const website = (body.website || '').trim().slice(0, 240);
  const channels = (body.channels || '').trim().slice(0, 200);
  const goal = (body.goal || '').trim().slice(0, 240);

  if (!businessType || !city) {
    return Response.json(
      { ok: false, error: 'Please enter your business type and city/service area.' },
      { status: 400 }
    );
  }

  const site = website ? await inspectPublicSite(website) : null;
  const apiKey = getEnv(locals, 'OPENAI_API_KEY');
  const model = getEnv(locals, 'OPENAI_MODEL') || 'gpt-4o-mini';

  if (!apiKey) {
    return Response.json(
      {
        ok: true,
        mode: 'demo',
        audit: buildDemoAudit({ businessType, city, channels, goal, site }),
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    const prompt = `Create a sharp, practical 3-point Growth & AI Conversion Audit for this business:
- Business Type: ${businessType}
- City / Service Area: ${city}
- Current Marketing Channels: ${channels || 'Not specified'}
- Primary Goal: ${goal || 'Generate and convert more qualified local leads'}
- Website Snapshot: ${site ? JSON.stringify(site) : 'No website provided'}

Context: You are writing on behalf of Swift Ad Solutions (Yelp Advertising Partner, Google PPC, Meta Ads, High-Converting Landing Pages, Analytics/Tracking, and AI Growth Systems like 24/7 Speed-to-Lead, Missed-Call AI Follow-up, and Review Automation).

Rules:
- Match the language of the input (English by default, Spanish if inputs are in Spanish).
- Be concrete and realistic — no fake statistics or guaranteed revenue promises.
- Return ONLY valid JSON with this exact schema:
{
  "score": number between 45 and 88,
  "headline": "Short punchy title",
  "summary": "2 concise sentences referencing their industry, city, and website snapshot if available",
  "opportunities": [
    {
      "area": "Short category name",
      "finding": "1–2 sentence diagnosis",
      "action": "1–2 sentence concrete recommendation",
      "impact": "Short expected outcome"
    }
  ],
  "recommendedServices": ["Service 1", "Service 2", "Service 3"],
  "nextStep": "1 sentence CTA for a Discovery Call"
}
Provide exactly 3 items in "opportunities".`;

    const raw = await callOpenAI({
      apiKey,
      model,
      temperature: 0.4,
      maxTokens: 750,
      jsonMode: true,
      messages: [
        {
          role: 'system',
          content: 'You are a senior performance marketing and AI growth strategist at Swift Ad Solutions. Output strictly valid JSON.',
        },
        { role: 'user', content: prompt },
      ],
    });

    const audit = JSON.parse(raw);
    return Response.json(
      { ok: true, mode: 'gpt', audit },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch {
    return Response.json(
      {
        ok: true,
        mode: 'fallback',
        audit: buildDemoAudit({ businessType, city, channels, goal, site }),
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }
};
