import type { APIRoute } from 'astro';
import { getClientIp, getEnv } from '../../lib/env';
import { deliverLead } from '../../lib/leads';
import { callOpenAI, type ChatMessage } from '../../lib/openai';
import { checkRateLimit } from '../../lib/rateLimit';

export const prerender = false;

const MAX_BYTES = 24576;

const SYSTEM_PROMPT = `You are Swift AI, the live Speed-to-Lead Growth Concierge for Swift Ad Solutions (swiftadsolutions.com), a digital marketing, advertising, and AI growth agency.

Agency capabilities you can accurately reference:
- Yelp Advertising Partner (dedicated Yelp campaign management & profile optimization)
- Google PPC (Search & Display) & Meta Ads
- AI Growth Systems (24/7 AI Speed-to-Lead chat/SMS qualification, Missed-Call AI Follow-up, AI Review & Reputation workflows, AI-assisted high-converting landing pages)
- Website & Landing Page Development, UI/UX Optimization
- Lead Generation Strategies, Content Creation, Social Media Management
- Analytics, Conversion Tracking & Reporting
- Corporate Event Management
- Featured Partners: Yelp, Google, Meta, BBB, Houzz, Thumbtack.

Your role & style:
- Be concise, warm, sharp, and consultative (2–4 sentences max per reply). No hype, no emojis overload.
- Match the user's language (English by default, or Spanish if the user writes in Spanish).
- Goal: understand the visitor's business type, target city/area, current ad channels (e.g., Yelp, Google, Meta), and main goal — then recommend 1–2 specific Swift solutions and invite them to schedule a Discovery Call.
- Never invent pricing, fake case-study numbers, or guarantees. If asked about pricing, explain that retainers depend on market competition and channels, and offer to scope it on a quick Discovery Call.

Return ONLY valid JSON with this exact shape:
{
  "reply": "Your concise conversational response here",
  "showHandoff": true or false (set true once you know their business/goal or if they ask to book/talk/get pricing),
  "suggestedPrompts": ["Short follow-up chip 1", "Short follow-up chip 2"]
}`;

interface IncomingMessage {
  role: 'user' | 'assistant';
  content: string;
}

function buildDemoReply(history: IncomingMessage[]): {
  reply: string;
  showHandoff: boolean;
  suggestedPrompts: string[];
} {
  const last = (history[history.length - 1]?.content || '').toLowerCase();
  const isSpanish = /\b(hola|precio|quiero|tengo|negocio|clientes|anuncios|agendar|llamada)\b/.test(last);

  if (history.length <= 1) {
    if (isSpanish) {
      return {
        reply:
          '¡Hola! En Swift Ad Solutions combinamos anuncios locales (Yelp Partner, Google PPC y Meta Ads) con sistemas de IA Speed-to-Lead para responder y calificar prospectos en segundos. ¿Qué rubro tiene tu negocio y en qué ciudad operás?',
        showHandoff: false,
        suggestedPrompts: ['Servicios para el hogar / Remodeling', 'Quiero más leads de Yelp y Google'],
      };
    }
    return {
      reply:
        'Hi! At Swift Ad Solutions we pair high-intent local ads (Yelp Advertising Partner, Google PPC, Meta) with AI Speed-to-Lead systems that respond and qualify leads in seconds. What industry is your business in and what city do you serve?',
      showHandoff: false,
      suggestedPrompts: ['Home services / local business', 'We need better Yelp & Google Ads ROI'],
    };
  }

  if (isSpanish) {
    return {
      reply:
        'Excelente enfoque. Para ese tipo de negocio suele funcionar muy bien combinar tráfico de alta intención (Yelp + Google PPC) con una landing rápida y un agente IA que califica en menos de 30 segundos. ¿Querés que nuestro equipo te prepare un plan rápido para una Discovery Call?',
      showHandoff: true,
      suggestedPrompts: ['Sí, agendar Discovery Call', '¿Cómo funciona el sistema IA?'],
    };
  }

  return {
    reply:
      'That is a strong fit for Swift. Pairing high-intent Yelp & Google PPC campaigns with a fast landing page and a 24/7 AI Speed-to-Lead qualifier typically plugs the biggest lead-leakage gap. Would you like our team to map out a tailored plan on a quick Discovery Call?',
    showHandoff: true,
    suggestedPrompts: ['Yes, book a Discovery Call', 'Tell me about AI Growth Systems'],
  };
}

export const POST: APIRoute = async ({ request, locals }) => {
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

  let body: {
    action?: 'chat' | 'handoff';
    messages?: IncomingMessage[];
    lead?: {
      name?: string;
      email?: string;
      phone?: string;
      company?: string;
      interest?: string;
    };
    url?: string;
    title?: string;
    utms?: Record<string, string>;
  };

  try {
    body = JSON.parse(rawText);
  } catch {
    return Response.json({ ok: false, error: 'Invalid JSON.' }, { status: 400 });
  }

  const apiKey = getEnv(locals, 'OPENAI_API_KEY');
  const model = getEnv(locals, 'OPENAI_MODEL') || 'gpt-4o-mini';

  const sanitizedHistory: IncomingMessage[] = Array.isArray(body.messages)
    ? body.messages
        .filter(
          (m): m is IncomingMessage =>
            (m.role === 'user' || m.role === 'assistant') &&
            typeof m.content === 'string' &&
            m.content.trim().length > 0
        )
        .slice(-10)
        .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 800) }))
    : [];

  // Lead handoff from AI Concierge -> Mini-CRM Webhook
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
      .map((m) => `${m.role === 'user' ? 'Visitor' : 'Swift AI'}: ${m.content}`)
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
        // Keep transcript fallback if summary fails
      }
    }

    await deliverLead(request, locals, {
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
    const messages: ChatMessage[] = [
      { role: 'system', content: SYSTEM_PROMPT },
      ...sanitizedHistory,
    ];
    const raw = await callOpenAI({
      apiKey,
      model,
      messages,
      temperature: 0.5,
      maxTokens: 320,
      jsonMode: true,
    });
    const parsed = JSON.parse(raw) as {
      reply?: string;
      showHandoff?: boolean;
      suggestedPrompts?: string[];
    };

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
};
