import { ensureDefaultTenant, recordVisit } from './_crm_db.js';
import { checkRateLimit, getClientIp, getEnv, signWebhookHeaders } from './_shared.js';

const MAX_BYTES = 8192;

function detectDevice(ua) {
  if (/tablet|ipad/i.test(ua)) return 'tablet';
  if (/mobile|iphone|android/i.test(ua)) return 'mobile';
  return 'desktop';
}

function detectBrowser(ua) {
  if (/edg\//i.test(ua)) return 'Edge';
  if (/chrome\//i.test(ua) && !/edg\//i.test(ua)) return 'Chrome';
  if (/safari\//i.test(ua) && !/chrome\//i.test(ua)) return 'Safari';
  if (/firefox\//i.test(ua)) return 'Firefox';
  return 'Other';
}

function detectOS(ua) {
  if (/windows/i.test(ua)) return 'Windows';
  if (/iphone|ipad|ios/i.test(ua)) return 'iOS';
  if (/mac os x|macintosh/i.test(ua)) return 'macOS';
  if (/android/i.test(ua)) return 'Android';
  if (/linux/i.test(ua)) return 'Linux';
  return 'Other';
}

export async function onRequestPost({ request, env }) {
  const ip = getClientIp(request);
  const rate = checkRateLimit(`track:${ip}`, 90, 60 * 1000);
  if (!rate.allowed) {
    return new Response(null, { status: 429 });
  }

  const analyticsUrl = getEnv(env, 'ANALYTICS_WEBHOOK_URL');
  const analyticsSecret = getEnv(env, 'ANALYTICS_WEBHOOK_SECRET');
  if (!analyticsUrl && !env?.DB) {
    return new Response(null, { status: 204 });
  }

  const rawText = await request.text();
  if (!rawText || new TextEncoder().encode(rawText).length > MAX_BYTES) {
    return new Response(null, { status: 413 });
  }

  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    return new Response(null, { status: 400 });
  }

  const ua = request.headers.get('user-agent') || '';
  const cf = request.cf || {};
  let referrerDomain = 'Direct';
  if (typeof body.referrer === 'string' && body.referrer.trim()) {
    try {
      referrerDomain = new URL(body.referrer).hostname.replace(/^www\./, '') || 'Direct';
    } catch {
      referrerDomain = 'Direct';
    }
  }

  const payload = {
    view_id: String(body.view_id || '').slice(0, 36),
    visitor_id: String(body.visitor_id || 'anon').slice(0, 80),
    session_id: String(body.session_id || 'sess').slice(0, 80),
    page_url: String(body.page_url || '').slice(0, 500),
    page_path: String(body.page_path || '/').slice(0, 240),
    page_title: String(body.page_title || '').slice(0, 240),
    referrer: String(body.referrer || '').slice(0, 500),
    referrer_domain: referrerDomain,
    utm_source: String(body.utm_source || '').slice(0, 120),
    utm_medium: String(body.utm_medium || '').slice(0, 120),
    utm_campaign: String(body.utm_campaign || '').slice(0, 160),
    dwell_seconds: Math.max(0, Math.min(Number(body.dwell_seconds || 0), 86400)),
    scroll_depth: Math.max(0, Math.min(Number(body.scroll_depth || 0), 100)),
    event_name: String(body.event_name || 'pageview').slice(0, 60),
    cta_label: String(body.cta_label || '').slice(0, 160),
    device_type: detectDevice(ua),
    browser: detectBrowser(ua),
    os: detectOS(ua),
    screen_res: String(body.screen_res || '').slice(0, 30),
    language: String(body.language || '').slice(0, 30),
    country: String(cf.country || request.headers.get('cf-ipcountry') || '').slice(0, 60),
    city: String(cf.city || '').slice(0, 80),
  };

  if (env?.DB) {
    try {
      await ensureDefaultTenant(env.DB, 'swift-main');
      await recordVisit(env.DB, 'swift-main', payload);
    } catch {
      // Non-blocking if D1 isn't initialized yet
    }
  }

  if (analyticsUrl) {
    try {
      const rawBody = JSON.stringify(payload);
      const headers = await signWebhookHeaders(analyticsSecret, rawBody);
      await fetch(analyticsUrl, {
        method: 'POST',
        headers,
        body: rawBody,
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // Non-blocking analytics
    }
  }

  return new Response(null, { status: 204 });
}
