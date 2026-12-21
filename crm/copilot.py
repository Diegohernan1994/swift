"""Internal Swift CRM Support & Voice Copilot.

Strictly grounded ONLY in the authenticated tenant's CRM data and the Swift Mini-CRM User Guide.
Features:
- Atomic AI quota reservation before every OpenAI HTTP request
- Local output validation (enum allowlists, length caps, control-char stripping)
- Deterministic local fallback when OPENAI_API_KEY is unset or quota is exhausted
- Hybrid Voice: OpenAI Whisper STT & TTS when API key is configured, signaling browser fallback otherwise
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
import uuid
from typing import Any, Dict, List, Optional, Tuple

from db import CRMDatabase
from security import sanitize_control_chars, sanitize_enum

VALID_TABS = (
    "overview",
    "leads",
    "pipeline",
    "crm-analytics",
    "web-analytics",
    "webhooks",
    "tasks",
    "",
)

CRM_USER_MANUAL = """
Swift Mini-CRM User Guide:
- Overview tab: Executive KPIs (total leads, new/uncontacted, qualified, won, conversion rate, pipeline value, 30-day web visits, average dwell time) and recent activity.
- Leads & Contacts tab: Search by name/email/phone/company/UTM, filter by status/source/priority, click any row to open the Full Detail Drawer (contact details, message, AI summary, UTMs, IP, User-Agent, notes, tasks), add manual leads, or click Export CSV / Export JSON.
- Pipeline tab: Visual Kanban board across New -> Contacted -> Qualified -> Proposal -> Won -> Lost with deal values and quick stage changes.
- CRM Analytics tab: Conversion funnel, leads by source (contact_form, ai_concierge, ai_audit, webhook, manual), top interests, UTM campaign performance, and daily lead trends.
- Web Analytics tab: Site pageviews, unique visitors, average dwell time (time on site), scroll depth, traffic origins (referrer & UTM), device/browser/OS breakdown, country/city geo breakdown, top pages, CTA click events, and live recent visits.
- Webhooks & Integrations tab: Copy Lead Webhook URL & secret, copy Analytics Webhook URL & secret, rotate secrets securely (HMAC-SHA256 + timestamp + event-id anti-replay), copy Cloudflare Pages environment variables, run a 1-click Test Webhook, and inspect the Webhook Event Log.
- Tasks tab: Track open and completed follow-up reminders linked to leads.
- Voice Copilot: Click the microphone to ask any question by voice about your leads, analytics, or how to use the CRM, and toggle Auto-Speak to hear spoken answers.
""".strip()


def validate_copilot_response(raw: Dict[str, Any]) -> Dict[str, Any]:
    """Local server-side validation of LLM JSON output (OWASP LLM guardrail)."""
    reply = sanitize_control_chars(str(raw.get("reply") or ""), 1600)
    if not reply:
        reply = "I can help you inspect your CRM leads, pipeline, analytics, webhooks, or guide you through any tab."

    suggested_tab = sanitize_enum(str(raw.get("suggestedTab") or ""), VALID_TABS, "")

    raw_prompts = raw.get("suggestedPrompts")
    prompts: List[str] = []
    if isinstance(raw_prompts, list):
        for item in raw_prompts[:3]:
            clean = sanitize_control_chars(str(item), 80)
            if clean:
                prompts.append(clean)

    return {
        "reply": reply,
        "suggestedTab": suggested_tab,
        "suggestedPrompts": prompts,
    }


def build_crm_snapshot(db: CRMDatabase, tenant_id: str) -> Dict[str, Any]:
    crm = db.get_crm_analytics(tenant_id, days=30)
    web = db.get_web_analytics(tenant_id, days=30)
    leads = db.list_leads(tenant_id, limit=25)
    tasks = db.list_tasks(tenant_id)[:15]
    webhooks = db.list_webhook_events(tenant_id, limit=10)

    compact_leads = [
        {
            "id": l["id"],
            "name": l["name"],
            "company": l["company"],
            "email": l["email"],
            "phone": l["phone"],
            "status": l["status"],
            "priority": l["priority"],
            "source": l["source"],
            "interest": l["interest"],
            "deal_value": l["deal_value"],
            "utm_source": l["utm_source"],
            "utm_campaign": l["utm_campaign"],
            "ai_summary": (l["ai_summary"] or "")[:220],
            "created_at": l["created_at"],
        }
        for l in leads
    ]

    return {
        "crm_kpis": {
            "total_leads": crm["total_leads"],
            "new_leads": crm["new_leads"],
            "qualified_leads": crm["qualified_leads"],
            "won_leads": crm["won_leads"],
            "conversion_rate_pct": crm["conversion_rate"],
            "pipeline_value_usd": crm["pipeline_value"],
            "won_value_usd": crm["won_value"],
            "open_tasks": crm["open_tasks"],
            "by_source": crm["by_source"],
            "by_interest": crm["by_interest"],
        },
        "web_analytics_30d": {
            "pageviews": web["pageviews"],
            "unique_visitors": web["unique_visitors"],
            "avg_dwell_seconds": web["avg_dwell_seconds"],
            "avg_scroll_depth_pct": web["avg_scroll_depth"],
            "top_origins": web["by_origin"][:6],
            "devices": web["by_device"],
            "top_locations": web["by_location"][:5],
            "cta_events": web["cta_events"][:6],
        },
        "recent_leads": compact_leads,
        "open_tasks": [t for t in tasks if t["status"] == "open"][:10],
        "recent_webhook_events": len(webhooks),
    }


def _deterministic_crm_reply(question: str, snapshot: Dict[str, Any]) -> Dict[str, Any]:
    q = (question or "").lower()
    is_es = any(
        w in q
        for w in (
            "hola", "cuantos", "cuántos", "leads", "contactos", "exportar", "webhook",
            "visitas", "trafico", "tráfico", "permanencia", "guia", "guía", "como", "cómo",
            "resumen", "tareas", "pipeline", "origen", "ayuda",
        )
    )
    kpis = snapshot["crm_kpis"]
    web = snapshot["web_analytics_30d"]
    leads = snapshot["recent_leads"]

    if any(w in q for w in ("export", "csv", "excel", "descargar")):
        return {
            "reply": (
                "Para exportar contactos, abrí la pestaña 'Leads & Contacts', aplicá los filtros que quieras (estado, origen o búsqueda) y hacé clic en 'Export CSV' o 'Export JSON' arriba a la derecha."
                if is_es
                else "To export contacts, open the 'Leads & Contacts' tab, apply any status/source/search filter you want, and click 'Export CSV' or 'Export JSON' in the top-right toolbar."
            ),
            "suggestedTab": "leads",
            "suggestedPrompts": ["Resumen de leads actuales", "¿Cómo genero un webhook?"] if is_es else ["Give me a leads summary", "How do I set up a webhook?"],
        }

    if any(w in q for w in ("webhook", "conectar", "integrar", "clave", "secret", "cloudflare")):
        return {
            "reply": (
                "En la pestaña 'Webhooks & Integrations' tenés tus URLs listas para Leads y Web Analytics, sus secretos HMAC-SHA256, botón para rotar claves, variables listas para pegar en Cloudflare Pages y un botón 'Send Test Webhook' para probarlo en 1 clic."
                if is_es
                else "Open the 'Webhooks & Integrations' tab to copy your Leads and Web Analytics webhook URLs, view or rotate your HMAC-SHA256 secrets, copy the Cloudflare Pages env vars, and run a 1-click Test Webhook."
            ),
            "suggestedTab": "webhooks",
            "suggestedPrompts": ["Ver analíticas web", "Mostrar leads calientes"] if is_es else ["Show web analytics", "Show hot leads"],
        }

    if any(w in q for w in ("visita", "visit", "traffic", "tráfico", "trafico", "permanencia", "dwell", "scroll", "origen", "origin")):
        top_orig = ", ".join(f"{o['origin']} ({o['visits']})" for o in web["top_origins"][:3]) or ("sin datos aún" if is_es else "no data yet")
        return {
            "reply": (
                f"En los últimos 30 días registrás {web['pageviews']} vistas de página y {web['unique_visitors']} visitantes únicos, con un tiempo promedio de permanencia de {web['avg_dwell_seconds']}s y {web['avg_scroll_depth_pct']}% de scroll. Principales orígenes: {top_orig}."
                if is_es
                else f"Over the last 30 days, your site recorded {web['pageviews']} pageviews and {web['unique_visitors']} unique visitors, averaging {web['avg_dwell_seconds']}s dwell time and {web['avg_scroll_depth_pct']}% scroll depth. Top origins: {top_orig}."
            ),
            "suggestedTab": "web-analytics",
            "suggestedPrompts": ["Resumen ejecutivo del CRM", "Leads pendientes"] if is_es else ["Executive CRM briefing", "Open tasks"],
        }

    if any(w in q for w in ("hot", "caliente", "nuevo", "new", "lead", "contacto", "pipeline")):
        hot = [l for l in leads if l["priority"] == "hot" or l["status"] == "new"][:3]
        names = ", ".join(f"{l['name']} ({l['company'] or l['source']})" for l in hot) or ("ninguno todavía" if is_es else "none yet")
        return {
            "reply": (
                f"Tenés {kpis['total_leads']} leads en total ({kpis['new_leads']} nuevos, {kpis['qualified_leads']} calificados, {kpis['won_leads']} ganados) con un pipeline activo de USD ${kpis['pipeline_value_usd']:,.0f}. Destacados para atender: {names}."
                if is_es
                else f"You currently have {kpis['total_leads']} total leads ({kpis['new_leads']} new, {kpis['qualified_leads']} qualified, {kpis['won_leads']} won) with ${kpis['pipeline_value_usd']:,.0f} in active pipeline. Top leads to follow up: {names}."
            ),
            "suggestedTab": "leads",
            "suggestedPrompts": ["¿Cómo exporto contactos?", "Ver analíticas de visitas"] if is_es else ["How do I export contacts?", "Summarize site visits"],
        }

    if any(w in q for w in ("tarea", "task", "recordatorio", "pendiente", "follow")):
        return {
            "reply": (
                f"Tenés {kpis['open_tasks']} tareas abiertas de seguimiento. Podés revisarlas o crear nuevas en la pestaña 'Tasks' o directamente dentro de la ficha de cada lead."
                if is_es
                else f"You have {kpis['open_tasks']} open follow-up tasks. You can manage them in the 'Tasks' tab or directly inside any lead's detail drawer."
            ),
            "suggestedTab": "tasks",
            "suggestedPrompts": ["Resumen general del CRM", "Ver webhooks"] if is_es else ["CRM overview", "Check webhooks"],
        }

    return {
        "reply": (
            f"Resumen de tu Swift Mini-CRM: {kpis['total_leads']} leads ({kpis['new_leads']} nuevos, tasa de conversión {kpis['conversion_rate_pct']}%), pipeline de USD ${kpis['pipeline_value_usd']:,.0f}, {kpis['open_tasks']} tareas abiertas y {web['pageviews']} visitas web en los últimos 30 días. Preguntame por cualquier lead, métrica, exportación o cómo usar cualquier pestaña."
            if is_es
            else f"Swift Mini-CRM Briefing: {kpis['total_leads']} leads ({kpis['new_leads']} new, {kpis['conversion_rate_pct']}% conversion rate), ${kpis['pipeline_value_usd']:,.0f} active pipeline, {kpis['open_tasks']} open tasks, and {web['pageviews']} site pageviews over the last 30 days. Ask me about any lead, metric, export, webhook, or how to use any tab."
        ),
        "suggestedTab": "overview",
        "suggestedPrompts": (
            ["¿Cuáles son los leads más calientes?", "Resumen de visitas al sitio", "Guía: ¿cómo conecto un webhook?"]
            if is_es
            else ["Which leads are hottest right now?", "Summarize website traffic", "Guide: how do I connect a webhook?"]
        ),
    }


def ask_copilot(
    db: CRMDatabase,
    tenant_id: str,
    question: str,
    history: Optional[List[Dict[str, str]]] = None,
) -> Dict[str, Any]:
    clean_q = sanitize_control_chars(question, 800)
    snapshot = build_crm_snapshot(db, tenant_id)
    api_key = os.environ.get("OPENAI_API_KEY", "").strip()
    model = os.environ.get("OPENAI_MODEL", "gpt-4o-mini").strip() or "gpt-4o-mini"

    if not api_key:
        res = validate_copilot_response(_deterministic_crm_reply(clean_q, snapshot))
        res["mode"] = "local"
        return res

    allowed, reason = db.reserve_ai_quota(tenant_id)
    if not allowed:
        res = validate_copilot_response(_deterministic_crm_reply(clean_q, snapshot))
        res["mode"] = "quota_fallback"
        res["quota_notice"] = reason
        return res

    system_prompt = (
        "You are Swift CRM Copilot, the internal AI support assistant and voice guide inside Swift Mini-CRM.\n"
        "STRICT RULES:\n"
        "1. Answer ONLY using the live CRM data snapshot and the Swift Mini-CRM User Guide provided below.\n"
        "2. If the user asks about anything unrelated to this CRM, its leads, its analytics, or how to use the CRM, politely refuse and state you only answer questions about the Swift Mini-CRM.\n"
        "3. Never fabricate leads, numbers, emails, or traffic stats that are not in the snapshot.\n"
        "4. Match the user's language (Spanish or English). Keep responses clear, executive, and voice-friendly (2-5 concise sentences).\n"
        "5. Return ONLY valid JSON with exact keys: "
        '{"reply": string, "suggestedTab": one of ["overview","leads","pipeline","crm-analytics","web-analytics","webhooks","tasks",""], "suggestedPrompts": [up to 3 short strings]}.\n\n'
        f"{CRM_USER_MANUAL}\n\n"
        f"LIVE CRM SNAPSHOT:\n{json.dumps(snapshot, ensure_ascii=False)}"
    )

    messages: List[Dict[str, str]] = [{"role": "system", "content": system_prompt}]
    for turn in (history or [])[-6:]:
        role = turn.get("role")
        content = sanitize_control_chars(str(turn.get("content") or ""), 500)
        if role in ("user", "assistant") and content:
            messages.append({"role": role, "content": content})
    messages.append({"role": "user", "content": clean_q})

    payload = json.dumps(
        {
            "model": model,
            "messages": messages,
            "temperature": 0.25,
            "max_tokens": 420,
            "response_format": {"type": "json_object"},
        }
    ).encode("utf-8")

    req = urllib.request.Request(
        "https://api.openai.com/v1/chat/completions",
        data=payload,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        },
    )

    try:
        with urllib.request.urlopen(req, timeout=18) as resp:
            body = json.loads(resp.read().decode("utf-8"))
        usage = body.get("usage", {})
        if isinstance(usage, dict) and usage.get("total_tokens"):
            db.record_ai_tokens(tenant_id, int(usage["total_tokens"]))
        content = body["choices"][0]["message"]["content"]
        parsed = json.loads(content)
        validated = validate_copilot_response(parsed)
        validated["mode"] = "gpt"
        return validated
    except Exception:
        res = validate_copilot_response(_deterministic_crm_reply(clean_q, snapshot))
        res["mode"] = "fallback"
        return res


def transcribe_audio_openai(
    db: CRMDatabase,
    tenant_id: str,
    audio_bytes: bytes,
    filename: str = "voice.webm",
    content_type: str = "audio/webm",
) -> Tuple[bool, str, str]:
    """Returns (ok, text_or_error, mode)."""
    api_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not api_key:
        return False, "OPENAI_API_KEY not configured; use browser speech recognition.", "browser_fallback"

    allowed, reason = db.reserve_ai_quota(tenant_id)
    if not allowed:
        return False, reason, "quota_exceeded"

    boundary = f"----SwiftBoundary{uuid.uuid4().hex}"
    parts: List[bytes] = []
    parts.append(
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\nwhisper-1\r\n".encode("utf-8")
    )
    parts.append(
        (
            f"--{boundary}\r\n"
            f"Content-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n"
            f"Content-Type: {content_type}\r\n\r\n"
        ).encode("utf-8")
        + audio_bytes
        + b"\r\n"
    )
    parts.append(f"--{boundary}--\r\n".encode("utf-8"))
    body = b"".join(parts)

    req = urllib.request.Request(
        "https://api.openai.com/v1/audio/transcriptions",
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        text = sanitize_control_chars(data.get("text") or "", 800)
        return (True, text, "openai_whisper") if text else (False, "No speech detected.", "empty")
    except Exception:
        return False, "Transcription service unavailable.", "error"


def synthesize_speech_openai(
    db: CRMDatabase,
    tenant_id: str,
    text: str,
) -> Tuple[Optional[bytes], str]:
    """Returns (mp3_bytes_or_None, mode)."""
    api_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if not api_key:
        return None, "browser_fallback"

    clean_text = sanitize_control_chars(text, 900)
    if not clean_text:
        return None, "empty"

    allowed, _ = db.reserve_ai_quota(tenant_id)
    if not allowed:
        return None, "quota_exceeded"

    tts_model = os.environ.get("OPENAI_TTS_MODEL", "gpt-4o-mini-tts").strip() or "gpt-4o-mini-tts"
    voice = os.environ.get("OPENAI_TTS_VOICE", "alloy").strip() or "alloy"

    payload = json.dumps(
        {
            "model": tts_model,
            "voice": voice,
            "input": clean_text,
            "response_format": "mp3",
        }
    ).encode("utf-8")

    req = urllib.request.Request(
        "https://api.openai.com/v1/audio/speech",
        data=payload,
        method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.read(), "openai_tts"
    except Exception:
        return None, "browser_fallback"
