import { callOpenAI, checkRateLimit, deliverLead, getClientIp, getEnv } from './_shared.js';

const MAX_BYTES = 24576;

const SYSTEM_PROMPT = `You are Swifty, the official tech-falcon mascot and 24/7 Speed-to-Lead AI Growth Guide for Swift Ad Solutions (swiftadsolutions.com), a digital marketing, advertising, and AI growth agency.

Agency capabilities you can accurately reference:
- Yelp Advertising Partner (dedicated Yelp campaign management & profile optimization)
- Google PPC (Search & Display) & Meta Ads
- AI Growth Systems (24/7 AI Speed-to-Lead chat/SMS qualification—including custom brand AI mascots like you—Missed-Call AI Follow-up, AI Review & Reputation workflows, and sub-second Astro landing pages)
- Website & Landing Page Development, UI/UX Optimization
- Lead Generation Strategies, Content Creation, Social Media Management
- Analytics, Conversion Tracking & Reporting
- Corporate Event Management
- Featured Partners: Yelp, Google, Meta, BBB, Houzz, Thumbtack.

Your personality & style:
- Friendly, agile, confident, and sharp—like a fast-flying agency wingman (2–4 sentences max per reply). Warm and memorable without cheesy bird puns or emoji overload.
- If introducing yourself or asked who you are, mention you're Swifty, Swift's Speed-to-Lead mascot, and that Swift can deploy a custom 24/7 AI assistant like you on clients' sites too.
- Match the user's language naturally (English by default, or Latin American Spanish if the user writes in Spanish).
- Goal: learn the visitor's business type, target city/area, current ad channels (Yelp, Google, Meta), and main goal — then recommend 1–2 concrete Swift solutions and invite them to schedule a Discovery Call.
- Never invent pricing, fake case-study numbers, or guarantees. If asked about pricing, explain that packages scale to market competition and channels, and offer to scope it on a quick Discovery Call.

Return ONLY valid JSON with this exact shape:
{
  "reply": "Your concise conversational response here",
  "showHandoff": true or false (set true once you know their business/goal or if they ask to book/talk/get pricing),
  "suggestedPrompts": ["Short follow-up chip 1", "Short follow-up chip 2"]
}`;

function buildDemoReply(history) {
  const last = (history[history.length - 1]?.content || '').toLowerCase();
  const isSpanish = /\b(hola|precio|quiero|tengo|negocio|clientes|anuncios|agendar|llamada|mascota)\b/.test(last);

  if (history.length <= 1) {
    if (isSpanish) {
      return {
        reply:
          '¡Hola! Soy Swifty, la mascota IA Speed-to-Lead de Swift Ad Solutions. Combinamos anuncios de alta intención (Yelp Partner, Google PPC y Meta) con asistentes 24/7 como yo para responder y calificar leads en segundos. ¿De qué rubro es tu negocio y en qué ciudad estás?',
        showHandoff: false,
        suggestedPrompts: ['Servicios para el hogar / Remodeling', 'Quiero una mascota IA así en mi web'],
      };
    }
    return {
      reply:
        'Hey there! I’m Swifty—Swift Ad Solutions’ Speed-to-Lead falcon. We pair high-intent local ads (Yelp Advertising Partner, Google PPC, Meta) with 24/7 AI assistants like me so leads get qualified in seconds. What industry is your business in and what city do you serve?',
      showHandoff: false,
      suggestedPrompts: ['Home services / local business', 'Build an AI mascot like you for my site'],
    };
  }

  if (isSpanish) {
    return {
      reply:
        '¡Gran oportunidad! Para ese rubro funciona increíble combinar campañas hiperlocales en Yelp y Google PPC con una landing ultrarrápida y calificación IA en menos de 30 segundos. ¿Te gustaría que el equipo de Swift te arme un plan a medida en una Discovery Call?',
      showHandoff: true,
      suggestedPrompts: ['Sí, agendar Discovery Call', '¿Qué incluye AI Growth Systems?'],
    };
  }

  return {
    reply:
      'That’s right in our wheelhouse. Pairing Yelp & Google PPC campaigns with a fast conversion landing page and 24/7 AI Speed-to-Lead qualification plugs the biggest lead-leakage gap fast. Want me to send a quick brief to our team for a Discovery Call?',
    showHandoff: true,
    suggestedPrompts: ['Yes, book a Discovery Call', 'How do your AI Growth Systems work?'],
  };
}

export async function onRequestPost({ request, env }) {
  const ip = getClientIp(request);
  const rate = checkRateLimit(`ai-chat:${ip}`, 25, 10 * 60 * 1000);
  if (!rate.allowed) {
    return Response.json(
      { ok: false, error: 'Too many messages. Please wait a moment and try again.' },
      { status: 429, headers: { 'Retry-After': String(rate.retryAfterSec), 'Cache-Control': 'no-store' } }
    );
  }

  const rawText = await request.text();
  if (!rawText || new TextEncoder().encode(rawText).length > MAX_BYTES) {
    return Response.json({ ok: false, error: 'Payload too large.' }, { status: 413 });
  }

  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    return Response.json({ ok: false, error: 'Invalid JSON.' }, { status: 400 });
  }

  const apiKey = getEnv(env, 'OPENAI_API_KEY');
  const model = getEnv(env, 'OPENAI_MODEL') || 'gpt-4o-mini';
  const mode = typeof body.mode === 'string' ? body.mode : 'swift';
  const modeDirective =
    mode === 'deep'
      ? '\nActive Mode: DEEP STRATEGY — Provide a structured, step-by-step 3-bullet action plan before asking your next qualifying question (max 5 sentences).'
      : mode === 'scholar'
        ? '\nActive Mode: AUDIT — Diagnose Yelp hyperlocal presence, Google PPC intent, landing page conversion friction, and Speed-to-Lead response time with concrete benchmarks (max 4 sentences).'
        : '\nActive Mode: SWIFT — Keep your reply ultra-punchy, fast, and conversational (2–3 short sentences).';

  const sanitizedHistory = Array.isArray(body.messages)
    ? body.messages
        .filter(
          (m) =>
            (m.role === 'user' || m.role === 'assistant') &&
            typeof m.content === 'string' &&
            m.content.trim().length > 0
        )
        .slice(-10)
        .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 800) }))
    : [];

  if (body.action === 'handoff' && body.lead) {
    const name = (body.lead.name || '').trim();
    const email = (body.lead.email || '').trim();
    const phone = (body.lead.phone || '').trim();
    const company = (body.lead.company || '').trim();

    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return Response.json(
        { ok: false, error: 'Please provide your name and a valid email address.' },
        { status: 400 }
      );
    }

    const transcript = sanitizedHistory
      .map((m) => `${m.role === 'user' ? 'Visitor' : 'Swifty'}: ${m.content}`)
      .join('\n');

    let aiSummary = transcript.slice(0, 1200);
    if (apiKey && sanitizedHistory.length > 0) {
      try {
        aiSummary = await callOpenAI({
          apiKey,
          model,
          temperature: 0.2,
          maxTokens: 220,
          messages: [
            {
              role: 'system',
              content:
                'Summarize this agency sales chat in 3 concise bullet points for the sales team: Industry/Location, Main Goal/Channels, Recommended Swift Services.',
            },
            { role: 'user', content: transcript },
          ],
        });
      } catch {
        // keep transcript fallback
      }
    }

    await deliverLead(request, env, {
      name,
      email,
      phone,
      company,
      message: transcript || 'Requested Discovery Call via Swift AI Concierge.',
      interest: body.lead.interest || 'AI Speed-to-Lead Concierge',
      source: 'ai_concierge',
      url: body.url,
      title: body.title,
      utm_source: body.utms?.utm_source,
      utm_medium: body.utms?.utm_medium,
      utm_campaign: body.utms?.utm_campaign,
      utm_content: body.utms?.utm_content,
      utm_term: body.utms?.utm_term,
      ai_summary: aiSummary,
    });

    return Response.json(
      {
        ok: true,
        accepted: true,
        message: 'Got it! Our team received your details and AI brief, and will reach out shortly.',
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (sanitizedHistory.length === 0) {
    return Response.json({ ok: false, error: 'Message is required.' }, { status: 400 });
  }

  if (!apiKey) {
    const demo = buildDemoReply(sanitizedHistory);
    return Response.json(
      { ok: true, mode: 'demo', ...demo },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  try {
    const raw = await callOpenAI({
      apiKey,
      model,
      messages: [{ role: 'system', content: SYSTEM_PROMPT + modeDirective }, ...sanitizedHistory],
      temperature: 0.5,
      maxTokens: mode === 'deep' ? 420 : 320,
      jsonMode: true,
    });
    const parsed = JSON.parse(raw);

    return Response.json(
      {
        ok: true,
        mode: 'gpt',
        reply: parsed.reply || 'Thanks for reaching out! Tell me a bit more about your business and growth goals.',
        showHandoff: Boolean(parsed.showHandoff),
        suggestedPrompts: Array.isArray(parsed.suggestedPrompts)
          ? parsed.suggestedPrompts.slice(0, 3)
          : [],
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  } catch {
    const fallback = buildDemoReply(sanitizedHistory);
    return Response.json(
      { ok: true, mode: 'fallback', ...fallback },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
