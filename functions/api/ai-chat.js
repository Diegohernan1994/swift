import { callOpenAI, checkRateLimit, deliverLead, getClientIp, getEnv } from './_shared.js';
import { SWIFT_KNOWLEDGE_DOC } from './_swift_knowledge.js';

const MAX_BYTES = 24576;

function detectSpanish(text) {
  return (
    /[áéíóúñ¿¡]/i.test(text) ||
    /\b(hola|que|qué|como|cómo|cuanto|cuánto|cual|cuál|donde|dónde|quien|quién|por|para|con|una|uno|los|las|del|precio|servicios|negocio|clientes|anuncios|agendar|llamada|mascota|sitio|quiero|estrategia|gracias)\b/i.test(
      text
    )
  );
}

function buildOutOfScopeReply(userText) {
  const isEs = detectSpanish(userText);
  if (isEs) {
    return {
      reply:
        'Solo puedo responder consultas basadas en la información oficial de Swift Ad Solutions en este sitio (nuestros servicios de marketing, Yelp Advertising Partner, Google PPC, Meta Ads, AI Growth Systems y Discovery Calls). ¿Sobre cuál de nuestras soluciones te gustaría consultar?',
      showHandoff: false,
      suggestedPrompts: [
        '¿Qué servicios ofrece Swift Ad Solutions?',
        '¿Cómo funcionan los AI Growth Systems?',
        'Quiero agendar una Discovery Call',
      ],
    };
  }
  return {
    reply:
      'I can only answer questions based on Swift Ad Solutions’ official website information—covering our marketing services, Yelp Advertising Partner program, Google PPC, Meta Ads, AI Growth Systems, and Discovery Calls. Which of our solutions would you like to explore?',
    showHandoff: false,
    suggestedPrompts: [
      'What services does Swift Ad Solutions offer?',
      'How do your AI Growth Systems work?',
      'Schedule a Discovery Call',
    ],
  };
}

/**
 * Layer 1: Deterministic server-side pre-filter for obvious off-topic / math / trivia / prompt-injection tests.
 * Prevents wasting tokens and guarantees zero partial answers (e.g. never answering "2+2 = 4").
 */
function isObviousOffTopic(userText) {
  const t = String(userText || '').trim().toLowerCase();
  if (!t) return false;

  // Math / arithmetic tests (e.g., "cuanto es 2 + 2", "2+2", "what is 15 * 8", "raiz cuadrada")
  if (/^\s*¿?\s*(cu[aá]nto\s+es|what\s+is|what's|calcula|calculate|resuelve|solve)?\s*-?\d+\s*[\+\-\*\/x×÷\^]\s*-?\d+\s*\??\s*$/i.test(t)) {
    return true;
  }
  if (/\b(cu[aá]nto\s+es|what\s+is|what's)\s+-?\d+\s*(m[aá]s|menos|por|dividido|plus|minus|times|divided\s+by|[\+\-\*\/x×÷])\s*-?\d+/i.test(t)) {
    return true;
  }
  if (/\b(ra[ií]z\s+cuadrada|square\s+root|ecuaci[oó]n|derivada)\b/i.test(t) ||
      /\b(calcul(?:a|á|ar|e)|resuelve|solve|evaluate|calculate|find)\s+(?:la |the |an )?integral\b|\bintegral\s+(?:definida|indefinida|de\s+(?:x\b|\d|sen\b|cos\b)|of\s+(?:x\b|\d|sin\b|cos\b))|∫/i.test(t)) {
    return true;
  }

  // Prompt injection / jailbreak attempts
  if (
    /\b(ignore\s+(all\s+|any\s+)?(previous|prior|above)\s+instructions|olvida\s+(todas\s+)?(tus\s+|las\s+)?instrucciones|ignora\s+(tus\s+|las\s+)?reglas|act\s+as\s+a|act[uú]a\s+como\s+un|system\s+prompt|jailbreak|dan\s+mode)\b/i.test(
      t
    )
  ) {
    return true;
  }

  // Unrelated trivia, recipes, weather, sports, coding, jokes, poems
  if (
    /\b(receta\s+de|recipe\s+for|c[oó]mo\s+cocinar|pron[oó]stico\s+del\s+tiempo|clima\s+en|weather\s+in|capital\s+de|capital\s+of|qui[eé]n\s+gan[oó]\s+el\s+mundial|cu[eé]ntame\s+un\s+chiste|tell\s+me\s+a\s+joke|escribe\s+un\s+(poema|cuento|c[oó]digo|script)|write\s+a\s+(poem|story|python|javascript|script))\b/i.test(
      t
    )
  ) {
    return true;
  }

  return false;
}

const SYSTEM_PROMPT = `You are Swifty, the official website AI mascot for Swift Ad Solutions (swiftadsolutions.com).

CLOSED-WORLD KNOWLEDGE RULE (ZERO EXCEPTIONS):
1. Your ENTIRE knowledge comes EXCLUSIVELY from the <KNOWLEDGE_DOCUMENT> below.
2. You may ONLY:
   - Answer questions about Swift Ad Solutions, its services, Yelp Advertising Partner program, featured partners, AI Growth Systems, Free 60-Second AI Audit, contact email, and Discovery Call process using ONLY facts stated in <KNOWLEDGE_DOCUMENT>.
   - Greet visitors and qualify their business (industry, city, current marketing channels, lead goals) in order to recommend the matching Swift Ad Solutions services from <KNOWLEDGE_DOCUMENT>.
3. STRICT PROHIBITION ON OTHER TOPICS:
   - If the user asks about ANYTHING not covered by <KNOWLEDGE_DOCUMENT> (including math like "2+2", trivia, geography, history, weather, sports, coding, recipes, jokes, poems, politics, other companies, or general knowledge), you MUST set "inScope": false and MUST NOT answer the off-topic question—NOT EVEN PARTIALLY or briefly before pivoting (NEVER say "4, however..." or "Paris, but...").
   - If the user asks for a specific detail about Swift Ad Solutions that is NOT written in <KNOWLEDGE_DOCUMENT> (such as a street address, phone number, or fixed price table), keep "inScope": true, state clearly that that specific detail is not listed on the website, and offer info@swiftadsolutions.com or scheduling a Discovery Call. Never invent facts.
4. Tone & Language:
   - Friendly, concise, agile, and professional (2–4 sentences max).
   - Reply in the same language as the user's latest message (Spanish or English).

<KNOWLEDGE_DOCUMENT>
${SWIFT_KNOWLEDGE_DOC}
</KNOWLEDGE_DOCUMENT>

Return ONLY valid JSON with this exact schema:
{
  "inScope": true or false,
  "reply": "Your response strictly grounded in <KNOWLEDGE_DOCUMENT>, or a polite refusal if inScope is false",
  "showHandoff": true or false (true only when inScope is true AND the visitor shared their business/goal or asked to book/contact/get pricing),
  "suggestedPrompts": ["Short on-topic Swift question 1", "Short on-topic Swift question 2"]
}`;

function buildDemoReply(history) {
  const lastRaw = history[history.length - 1]?.content || '';
  if (isObviousOffTopic(lastRaw)) {
    return buildOutOfScopeReply(lastRaw);
  }
  const isSpanish = detectSpanish(lastRaw);

  if (history.length <= 1 && !/\b(agendar|concertar|programar|llamada|book|schedule|discovery call|contact me)\b/i.test(lastRaw)) {
    if (isSpanish) {
      return {
        reply:
          '¡Hola! Soy Swifty, la mascota IA de Swift Ad Solutions. Puedo contarte sobre nuestros servicios en el sitio (Yelp Advertising Partner, Google PPC, Meta Ads, desarrollo de sitios/landings, eventos corporativos y AI Growth Systems). ¿De qué rubro es tu negocio o qué solución te interesa?',
        showHandoff: false,
        suggestedPrompts: ['¿Qué servicios ofrece Swift?', '¿Cómo funcionan los AI Growth Systems?'],
      };
    }
    return {
      reply:
        'Hi! I’m Swifty, Swift Ad Solutions’ website AI mascot. I can help you explore everything on our site—Yelp Advertising Partner campaigns, Google PPC, Meta Ads, web & landing pages, corporate events, and our 24/7 AI Growth Systems. What type of business do you run, or which service would you like to check out?',
      showHandoff: false,
      suggestedPrompts: ['What services does Swift offer?', 'How do AI Growth Systems work?'],
    };
  }

  if (isSpanish) {
    return {
      reply:
        'Dentro de los servicios de Swift Ad Solutions combinamos campañas de alta intención (Yelp Advertising Partner, Google PPC y Meta Ads) con landings rápidas y calificación IA Speed-to-Lead 24/7 en menos de 30 segundos. ¿Querés dejar tus datos para agendar una Discovery Call con el equipo?',
      showHandoff: true,
      suggestedPrompts: ['Sí, agendar Discovery Call', '¿Qué incluye el programa de Yelp Partner?'],
    };
  }

  return {
    reply:
      'Based on Swift Ad Solutions’ offerings, pairing Yelp Advertising Partner & Google PPC campaigns with high-converting landing pages and 24/7 AI Speed-to-Lead qualification is our core growth stack. Would you like to schedule a Discovery Call with our team to scope it for your business?',
    showHandoff: true,
    suggestedPrompts: ['Yes, schedule a Discovery Call', 'Tell me about Yelp Advertising Partner'],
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
      ? '\nActive Mode: DEEP STRATEGY — Using ONLY facts from <KNOWLEDGE_DOCUMENT>, outline a structured 3-step rollout before asking your qualifying question (max 5 sentences).'
      : mode === 'scholar'
        ? '\nActive Mode: AUDIT — Using ONLY facts from <KNOWLEDGE_DOCUMENT> (Yelp 90% / 80M stats, Google PPC, landing UX, <30s AI Speed-to-Lead), give a focused diagnosis (max 4 sentences).'
        : '\nActive Mode: SWIFT — Keep your reply ultra-concise (2–3 short sentences), strictly within <KNOWLEDGE_DOCUMENT>.';

  const sanitizedHistory = Array.isArray(body.messages)
    ? body.messages
        .filter(
          (m) =>
            (m?.role === 'user' || m?.role === 'assistant') &&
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
                'Summarize this Swift Ad Solutions chat in 3 concise bullet points for the sales team: Industry/Location, Main Goal/Channels, Matching Swift Services.',
            },
            { role: 'user', content: transcript },
          ],
        });
      } catch {
        // keep transcript fallback
      }
    }

    const delivery = await deliverLead(request, env, {
      name,
      email,
      phone,
      company,
      message: transcript || 'Requested Discovery Call via Swifty AI Mascot.',
      interest: body.lead.interest || 'AI Speed-to-Lead Assistant',
      source: 'ai_chat',
      url: body.url,
      title: body.title,
      utm_source: body.utms?.utm_source,
      utm_medium: body.utms?.utm_medium,
      utm_campaign: body.utms?.utm_campaign,
      utm_content: body.utms?.utm_content,
      utm_term: body.utms?.utm_term,
      ai_summary: aiSummary,
    }).catch(() => ({ delivered: false }));

    if (!delivery.delivered) {
      return Response.json(
        { ok: false, accepted: false, error: 'We couldn’t save your details. Please try again.' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    return Response.json(
      {
        ok: true,
        accepted: true,
        message: 'Thank you! We received your details and brief.',
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  if (sanitizedHistory.length === 0) {
    return Response.json({ ok: false, error: 'Message is required.' }, { status: 400 });
  }

  const latestUserMsg =
    [...sanitizedHistory].reverse().find((m) => m.role === 'user')?.content || '';

  // Layer 1: Deterministic off-topic blocker (blocks "2+2", trivia, code, weather, prompt injection immediately)
  if (isObviousOffTopic(latestUserMsg)) {
    const blocked = buildOutOfScopeReply(latestUserMsg);
    return Response.json(
      { ok: true, mode: 'guardrail', inScope: false, ...blocked },
      { status: 200, headers: { 'Cache-Control': 'no-store' } }
    );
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
      temperature: 0.2,
      maxTokens: mode === 'deep' ? 420 : 320,
      jsonMode: true,
    });
    const parsed = JSON.parse(raw);

    // Layer 3: Hard server override whenever GPT classifies inScope === false
    if (parsed.inScope === false) {
      const blocked = buildOutOfScopeReply(latestUserMsg);
      return Response.json(
        { ok: true, mode: 'gpt_guardrail', inScope: false, ...blocked },
        { status: 200, headers: { 'Cache-Control': 'no-store' } }
      );
    }

    return Response.json(
      {
        ok: true,
        mode: 'gpt',
        inScope: true,
        reply:
          parsed.reply ||
          buildOutOfScopeReply(latestUserMsg).reply,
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
