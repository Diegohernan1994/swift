"""Swift Mini-CRM HTTP Server (stdlib-only, OWASP-hardened).

Explicit CSRF Exemptions (by design, per saas_ai_security_architecture):
  1. POST /api/auth/setup           - Bootstrap only (disabled in production, requires ALLOW_SETUP=1 & 0 users)
  2. POST /api/auth/login           - Unauthenticated credential exchange
  3. POST /api/webhook/leads/*      - Server-to-server HMAC-SHA256 + timestamp + event-id anti-replay (no cookies)
  4. POST /api/webhook/analytics/*  - Server-to-server HMAC-SHA256 + timestamp + event-id anti-replay (no cookies)
All other mutating routes (POST, PATCH, PUT, DELETE), including POST /api/auth/logout, require a valid
session cookie AND matching X-CSRF-Token header.
"""

from __future__ import annotations

import csv
import hmac
import io
import json
import mimetypes
import os
import time
import urllib.parse
from http import cookies as http_cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

from copilot import ask_copilot, synthesize_speech_openai, transcribe_audio_openai
from db import CRMDatabase
from security import (
    SlidingWindowRateLimiter,
    build_security_headers,
    compute_webhook_signature,
    extract_client_ip,
    generate_token,
    redact_secrets,
    sanitize_control_chars,
    validate_production_config,
    verify_password,
    verify_webhook_request,
)

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR / "public"
SESSION_COOKIE_NAME = "swift_crm_session"
MAX_JSON_BYTES = 128_000
MAX_AUDIO_BYTES = 5_000_000

CSV_EXPORT_FIELDS = [
    "id",
    "name",
    "email",
    "phone",
    "company",
    "status",
    "priority",
    "deal_value",
    "interest",
    "source",
    "city",
    "website",
    "message",
    "ai_summary",
    "page_url",
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_content",
    "utm_term",
    "assigned_to",
    "submission_date_time",
    "created_at",
]


class SwiftCRMServer(ThreadingHTTPServer):
    allow_reuse_address = True

    def __init__(self, server_address: Tuple[str, int], db: CRMDatabase) -> None:
        super().__init__(server_address, SwiftCRMHandler)
        self.db = db
        self.rate_limiter = SlidingWindowRateLimiter()


class SwiftCRMHandler(BaseHTTPRequestHandler):
    server: SwiftCRMServer

    def log_message(self, format: str, *args: Any) -> None:
        if os.environ.get("QUIET_LOGS") == "1":
            return
        msg = redact_secrets(format % args)
        print(f"[swift-crm] {self.address_string()} - {msg}")

    def _is_https(self) -> bool:
        env = os.environ.get("ENV", "development").strip().lower()
        public_url = os.environ.get("PUBLIC_PANEL_URL", "").strip().lower()
        return env == "production" or public_url.startswith("https://")

    def _headers_dict(self) -> Dict[str, str]:
        return {k.lower(): v for k, v in self.headers.items()}

    def _client_ip(self) -> str:
        return extract_client_ip(self.client_address[0], self._headers_dict())

    def _send_bytes(
        self,
        status: int,
        body: bytes,
        content_type: str,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> None:
        origin = self.headers.get("Origin")
        sec_headers = build_security_headers(self._is_https(), origin)
        self.send_response(status)
        for k, v in sec_headers.items():
            self.send_header(k, v)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_json(
        self,
        status: int,
        payload: Dict[str, Any],
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send_bytes(status, body, "application/json; charset=utf-8", extra_headers)

    def _read_body(self, max_bytes: int = MAX_JSON_BYTES) -> Optional[bytes]:
        raw_len = self.headers.get("Content-Length")
        try:
            length = int(raw_len) if raw_len else 0
        except ValueError:
            self._send_json(400, {"ok": False, "error": "Invalid Content-Length."})
            return None
        if length < 0 or length > max_bytes:
            self._send_json(413, {"ok": False, "error": "Payload too large."})
            return None
        return self.rfile.read(length) if length > 0 else b""

    def _read_json(self, max_bytes: int = MAX_JSON_BYTES) -> Optional[Dict[str, Any]]:
        raw = self._read_body(max_bytes)
        if raw is None:
            return None
        if not raw:
            return {}
        try:
            parsed = json.loads(raw.decode("utf-8"))
            if not isinstance(parsed, dict):
                self._send_json(400, {"ok": False, "error": "Expected JSON object."})
                return None
            return parsed
        except Exception:
            self._send_json(400, {"ok": False, "error": "Invalid JSON body."})
            return None

    def _get_session(self) -> Optional[Dict[str, Any]]:
        raw_cookie = self.headers.get("Cookie", "")
        if not raw_cookie:
            return None
        jar = http_cookies.SimpleCookie()
        try:
            jar.load(raw_cookie)
        except Exception:
            return None
        morsel = jar.get(SESSION_COOKIE_NAME)
        if not morsel or not morsel.value:
            return None
        return self.server.db.get_session(morsel.value)

    def _require_auth(self, require_csrf: bool = False) -> Optional[Dict[str, Any]]:
        session = self._get_session()
        if not session:
            self._send_json(401, {"ok": False, "error": "Authentication required."})
            return None
        if require_csrf:
            provided = (self.headers.get("X-CSRF-Token") or "").strip()
            if not provided or not hmac.compare_digest(provided, session["csrf_token"]):
                self._send_json(403, {"ok": False, "error": "Invalid or missing CSRF token."})
                return None
        return session

    def _make_session_cookie(self, token: str, max_age: int = 86400) -> str:
        parts = [
            f"{SESSION_COOKIE_NAME}={token}",
            "HttpOnly",
            "SameSite=Strict",
            "Path=/",
            f"Max-Age={max_age}",
        ]
        if self._is_https():
            parts.append("Secure")
        return "; ".join(parts)

    def _public_base_url(self) -> str:
        configured = os.environ.get("PUBLIC_PANEL_URL", "").strip().rstrip("/")
        if configured:
            return configured
        host = self.headers.get("Host") or f"127.0.0.1:{self.server.server_port}"
        scheme = "https" if self._is_https() else "http"
        return f"{scheme}://{host}"

    # ---------- HTTP Verbs ----------

    def do_OPTIONS(self) -> None:
        self._send_bytes(204, b"", "text/plain; charset=utf-8")

    def do_HEAD(self) -> None:
        self.do_GET()

    def do_GET(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/health":
            return self._send_json(200, {"ok": True, "service": "swift-mini-crm"})

        if path == "/api/auth/me":
            return self._handle_auth_me()

        if path == "/api/leads":
            return self._handle_list_leads(qs)

        if path == "/api/leads/export":
            return self._handle_export_leads(qs)

        if path.startswith("/api/leads/"):
            lead_id = path.removeprefix("/api/leads/").strip("/")
            if "/" not in lead_id and lead_id:
                return self._handle_get_lead(lead_id)

        if path == "/api/tasks":
            return self._handle_list_tasks()

        if path == "/api/analytics/crm":
            return self._handle_crm_analytics(qs)

        if path == "/api/analytics/web":
            return self._handle_web_analytics(qs)

        if path == "/api/webhooks/config":
            return self._handle_webhook_config()

        if path.startswith("/api/"):
            return self._send_json(404, {"ok": False, "error": "Not found."})

        return self._serve_static(path)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        # CSRF-exempt bootstrap & auth login
        if path == "/api/auth/setup":
            return self._handle_setup()
        if path == "/api/auth/login":
            return self._handle_login()

        # CSRF-exempt signed server-to-server webhooks
        if path.startswith("/api/webhook/leads/"):
            tenant_id = path.removeprefix("/api/webhook/leads/").strip("/")
            return self._handle_webhook_leads(tenant_id)
        if path.startswith("/api/webhook/analytics/"):
            tenant_id = path.removeprefix("/api/webhook/analytics/").strip("/")
            return self._handle_webhook_analytics(tenant_id)

        # Authenticated + CSRF-protected routes
        if path == "/api/auth/logout":
            return self._handle_logout()
        if path == "/api/leads":
            return self._handle_create_lead()
        if path.startswith("/api/leads/") and path.endswith("/notes"):
            lead_id = path.removeprefix("/api/leads/").removesuffix("/notes").strip("/")
            return self._handle_add_note(lead_id)
        if path == "/api/tasks":
            return self._handle_create_task()
        if path == "/api/webhooks/rotate":
            return self._handle_webhook_rotate()
        if path == "/api/webhooks/test":
            return self._handle_webhook_test()
        if path == "/api/copilot/chat":
            return self._handle_copilot_chat()
        if path == "/api/copilot/transcribe":
            return self._handle_copilot_transcribe()
        if path == "/api/copilot/speak":
            return self._handle_copilot_speak()
        if path == "/api/demo/seed":
            return self._handle_seed_demo()

        return self._send_json(404, {"ok": False, "error": "Not found."})

    def do_PATCH(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path.startswith("/api/leads/"):
            lead_id = path.removeprefix("/api/leads/").strip("/")
            if "/" not in lead_id and lead_id:
                return self._handle_update_lead(lead_id)
        if path.startswith("/api/tasks/"):
            task_id = path.removeprefix("/api/tasks/").strip("/")
            if "/" not in task_id and task_id:
                return self._handle_update_task(task_id)

        return self._send_json(404, {"ok": False, "error": "Not found."})

    def do_DELETE(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path.startswith("/api/leads/"):
            lead_id = path.removeprefix("/api/leads/").strip("/")
            if "/" not in lead_id and lead_id:
                return self._handle_delete_lead(lead_id)

        return self._send_json(404, {"ok": False, "error": "Not found."})

    # ---------- Auth Handlers ----------

    def _handle_auth_me(self) -> None:
        env = os.environ.get("ENV", "development").strip().lower()
        allow_setup = os.environ.get("ALLOW_SETUP", "0").strip() == "1"
        setup_allowed = env != "production" and allow_setup and self.server.db.count_users() == 0
        session = self._get_session()
        if not session:
            return self._send_json(
                200,
                {
                    "ok": True,
                    "authenticated": False,
                    "setupAllowed": setup_allowed,
                    "voiceMode": "hybrid_openai" if os.environ.get("OPENAI_API_KEY", "").strip() else "browser",
                },
            )
        tenant = self.server.db.get_tenant(session["tenant_id"])
        return self._send_json(
            200,
            {
                "ok": True,
                "authenticated": True,
                "setupAllowed": False,
                "csrfToken": session["csrf_token"],
                "user": {
                    "id": session["user_id"],
                    "username": session["username"],
                    "full_name": session["full_name"],
                    "role": session["role"],
                },
                "tenant": {
                    "id": tenant["id"] if tenant else session["tenant_id"],
                    "name": tenant["name"] if tenant else "Swift Ad Solutions",
                    "domain": tenant["domain"] if tenant else "swiftadsolutions.com",
                },
                "voiceMode": "hybrid_openai" if os.environ.get("OPENAI_API_KEY", "").strip() else "browser",
            },
        )

    def _handle_setup(self) -> None:
        env = os.environ.get("ENV", "development").strip().lower()
        allow_setup = os.environ.get("ALLOW_SETUP", "0").strip() == "1"
        if env == "production" or not allow_setup or self.server.db.count_users() > 0:
            return self._send_json(403, {"ok": False, "error": "Setup is disabled."})

        body = self._read_json()
        if body is None:
            return
        username = sanitize_control_chars(str(body.get("username") or ""), 80).lower()
        password = str(body.get("password") or "")
        full_name = sanitize_control_chars(str(body.get("full_name") or "Swift Admin"), 120)
        tenant = self.server.db.ensure_default_tenant()
        try:
            user = self.server.db.create_user(
                tenant["id"], username, password, role="superadmin", full_name=full_name
            )
        except ValueError as err:
            return self._send_json(400, {"ok": False, "error": str(err)})
        sess = self.server.db.create_session(user["id"], tenant["id"])
        return self._send_json(
            201,
            {"ok": True, "user": user, "csrfToken": sess["csrf_token"]},
            {"Set-Cookie": self._make_session_cookie(sess["token"])},
        )

    def _handle_login(self) -> None:
        ip = self._client_ip()
        ok_ip, retry_ip = self.server.rate_limiter.check(f"login:ip:{ip}", 5, 15 * 60)
        if not ok_ip:
            return self._send_json(
                429,
                {"ok": False, "error": "Too many login attempts. Please wait and try again."},
                {"Retry-After": str(retry_ip)},
            )

        body = self._read_json()
        if body is None:
            return
        username = sanitize_control_chars(str(body.get("username") or ""), 80).lower()
        password = str(body.get("password") or "")
        if not username or not password:
            return self._send_json(400, {"ok": False, "error": "Username and password are required."})

        ok_acc, retry_acc = self.server.rate_limiter.check(f"login:user:{username}", 5, 15 * 60)
        if not ok_acc:
            return self._send_json(
                429,
                {"ok": False, "error": "Account temporarily locked due to failed attempts."},
                {"Retry-After": str(retry_acc)},
            )

        user = self.server.db.get_user_by_username(username)
        if not user or not verify_password(password, user["password_hash"]):
            return self._send_json(401, {"ok": False, "error": "Invalid credentials."})

        sess = self.server.db.create_session(user["id"], user["tenant_id"])
        return self._send_json(
            200,
            {
                "ok": True,
                "csrfToken": sess["csrf_token"],
                "user": {
                    "id": user["id"],
                    "username": user["username"],
                    "full_name": user["full_name"],
                    "role": user["role"],
                },
            },
            {"Set-Cookie": self._make_session_cookie(sess["token"])},
        )

    def _handle_logout(self) -> None:
        session = self._require_auth(require_csrf=True)
        if not session:
            return
        self.server.db.delete_session(session["token"])
        return self._send_json(
            200,
            {"ok": True},
            {"Set-Cookie": self._make_session_cookie("", max_age=0)},
        )

    # ---------- Leads Handlers ----------

    def _handle_list_leads(self, qs: Dict[str, Any]) -> None:
        session = self._require_auth()
        if not session:
            return
        leads = self.server.db.list_leads(
            session["tenant_id"],
            status=(qs.get("status") or [""])[0],
            source=(qs.get("source") or [""])[0],
            priority=(qs.get("priority") or [""])[0],
            search=(qs.get("search") or [""])[0],
        )
        return self._send_json(200, {"ok": True, "leads": leads})

    def _handle_get_lead(self, lead_id: str) -> None:
        session = self._require_auth()
        if not session:
            return
        lead = self.server.db.get_lead(session["tenant_id"], lead_id)
        if not lead:
            return self._send_json(404, {"ok": False, "error": "Lead not found."})
        return self._send_json(200, {"ok": True, "lead": lead})

    def _handle_create_lead(self) -> None:
        session = self._require_auth(require_csrf=True)
        if not session:
            return
        body = self._read_json()
        if body is None:
            return
        if not str(body.get("name") or "").strip():
            return self._send_json(400, {"ok": False, "error": "Lead name is required."})
        body.setdefault("source", "manual")
        lead = self.server.db.create_lead(session["tenant_id"], body)
        return self._send_json(201, {"ok": True, "lead": lead})

    def _handle_update_lead(self, lead_id: str) -> None:
        session = self._require_auth(require_csrf=True)
        if not session:
            return
        body = self._read_json()
        if body is None:
            return
        updated = self.server.db.update_lead(session["tenant_id"], lead_id, body)
        if not updated:
            return self._send_json(404, {"ok": False, "error": "Lead not found."})
        return self._send_json(200, {"ok": True, "lead": updated})

    def _handle_delete_lead(self, lead_id: str) -> None:
        session = self._require_auth(require_csrf=True)
        if not session:
            return
        deleted = self.server.db.delete_lead(session["tenant_id"], lead_id)
        if not deleted:
            return self._send_json(404, {"ok": False, "error": "Lead not found."})
        return self._send_json(200, {"ok": True})

    def _handle_add_note(self, lead_id: str) -> None:
        session = self._require_auth(require_csrf=True)
        if not session:
            return
        body = self._read_json()
        if body is None:
            return
        try:
            note = self.server.db.add_lead_note(
                session["tenant_id"],
                lead_id,
                session["full_name"] or session["username"],
                str(body.get("body") or ""),
            )
        except ValueError as err:
            return self._send_json(400, {"ok": False, "error": str(err)})
        if not note:
            return self._send_json(404, {"ok": False, "error": "Lead not found."})
        return self._send_json(201, {"ok": True, "note": note})

    def _handle_export_leads(self, qs: Dict[str, Any]) -> None:
        session = self._require_auth()
        if not session:
            return
        fmt = ((qs.get("format") or ["csv"])[0] or "csv").lower()
        leads = self.server.db.list_leads(
            session["tenant_id"],
            status=(qs.get("status") or [""])[0],
            source=(qs.get("source") or [""])[0],
            priority=(qs.get("priority") or [""])[0],
            search=(qs.get("search") or [""])[0],
            limit=1000,
        )
        if fmt == "json":
            payload = json.dumps({"exported_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "count": len(leads), "leads": leads}, ensure_ascii=False, indent=2).encode("utf-8")
            return self._send_bytes(
                200,
                payload,
                "application/json; charset=utf-8",
                {"Content-Disposition": 'attachment; filename="swift-crm-leads.json"'},
            )

        buf = io.StringIO()
        writer = csv.DictWriter(buf, fieldnames=CSV_EXPORT_FIELDS, extrasaction="ignore")
        writer.writeheader()
        for row in leads:
            writer.writerow(row)
        # UTF-8 BOM for clean Excel opening
        csv_bytes = ("\ufeff" + buf.getvalue()).encode("utf-8")
        return self._send_bytes(
            200,
            csv_bytes,
            "text/csv; charset=utf-8",
            {"Content-Disposition": 'attachment; filename="swift-crm-leads.csv"'},
        )

    # ---------- Tasks Handlers ----------

    def _handle_list_tasks(self) -> None:
        session = self._require_auth()
        if not session:
            return
        return self._send_json(200, {"ok": True, "tasks": self.server.db.list_tasks(session["tenant_id"])})

    def _handle_create_task(self) -> None:
        session = self._require_auth(require_csrf=True)
        if not session:
            return
        body = self._read_json()
        if body is None:
            return
        try:
            task = self.server.db.create_task(session["tenant_id"], body)
        except ValueError as err:
            return self._send_json(400, {"ok": False, "error": str(err)})
        return self._send_json(201, {"ok": True, "task": task})

    def _handle_update_task(self, task_id: str) -> None:
        session = self._require_auth(require_csrf=True)
        if not session:
            return
        body = self._read_json()
        if body is None:
            return
        ok = self.server.db.update_task(session["tenant_id"], task_id, str(body.get("status") or "open"))
        if not ok:
            return self._send_json(404, {"ok": False, "error": "Task not found."})
        return self._send_json(200, {"ok": True})

    # ---------- Analytics Handlers ----------

    def _handle_crm_analytics(self, qs: Dict[str, Any]) -> None:
        session = self._require_auth()
        if not session:
            return
        try:
            days = max(1, min(int((qs.get("days") or ["30"])[0]), 365))
        except ValueError:
            days = 30
        return self._send_json(200, {"ok": True, "analytics": self.server.db.get_crm_analytics(session["tenant_id"], days)})

    def _handle_web_analytics(self, qs: Dict[str, Any]) -> None:
        session = self._require_auth()
        if not session:
            return
        try:
            days = max(1, min(int((qs.get("days") or ["30"])[0]), 365))
        except ValueError:
            days = 30
        return self._send_json(200, {"ok": True, "analytics": self.server.db.get_web_analytics(session["tenant_id"], days)})

    # ---------- Webhooks Management & Signed Ingestion ----------

    def _handle_webhook_config(self) -> None:
        session = self._require_auth()
        if not session:
            return
        tenant = self.server.db.get_tenant(session["tenant_id"])
        if not tenant:
            return self._send_json(404, {"ok": False, "error": "Tenant not found."})
        base = self._public_base_url()
        tid = tenant["id"]
        lead_url = f"{base}/api/webhook/leads/{tid}"
        analytics_url = f"{base}/api/webhook/analytics/{tid}"
        events = self.server.db.list_webhook_events(tid, limit=30)
        return self._send_json(
            200,
            {
                "ok": True,
                "tenant_id": tid,
                "leads_webhook_url": lead_url,
                "leads_webhook_secret": tenant["webhook_secret"],
                "analytics_webhook_url": analytics_url,
                "analytics_webhook_secret": tenant["analytics_secret"],
                "cloudflare_env_snippet": (
                    f"LEAD_WEBHOOK_URL={lead_url}\n"
                    f"LEAD_WEBHOOK_SECRET={tenant['webhook_secret']}\n"
                    f"ANALYTICS_WEBHOOK_URL={analytics_url}\n"
                    f"ANALYTICS_WEBHOOK_SECRET={tenant['analytics_secret']}"
                ),
                "events": events,
            },
        )

    def _handle_webhook_rotate(self) -> None:
        session = self._require_auth(require_csrf=True)
        if not session:
            return
        body = self._read_json()
        if body is None:
            return
        kind = "analytics" if body.get("kind") == "analytics" else "leads"
        new_secret = self.server.db.rotate_webhook_secret(session["tenant_id"], kind)
        return self._send_json(200, {"ok": True, "kind": kind, "secret": new_secret})

    def _handle_webhook_test(self) -> None:
        session = self._require_auth(require_csrf=True)
        if not session:
            return
        tenant = self.server.db.get_tenant(session["tenant_id"])
        if not tenant:
            return self._send_json(404, {"ok": False, "error": "Tenant not found."})
        event_id = f"test_{generate_token(8)}"
        payload = {
            "name": "Jordan Blake (Webhook Test)",
            "email": "jordan.blake@example.com",
            "phone": "+1 (310) 555-0192",
            "company": "Pacific Coast Remodeling",
            "message": "Simulated signed webhook test from Swift Mini-CRM.",
            "interest": "Yelp + AI Speed-to-Lead",
            "source": "webhook",
            "deal_value": 4500,
            "utm_source": "yelp",
            "utm_medium": "cpc",
            "utm_campaign": "la_home_services_q4",
            "ai_summary": "High-intent remodeling lead requesting Yelp Advertising Partner + AI Speed-to-Lead setup.",
        }
        raw = json.dumps(payload).encode("utf-8")
        ts = str(int(time.time()))
        sig = compute_webhook_signature(tenant["webhook_secret"], ts, event_id, raw)
        valid, _ = verify_webhook_request(tenant["webhook_secret"], ts, event_id, sig, raw)
        if not valid:
            return self._send_json(500, {"ok": False, "error": "Self-test signature verification failed."})
        self.server.db.register_webhook_event_atomic(
            tenant["id"], event_id, "leads_test", self._client_ip(), payload["name"]
        )
        lead = self.server.db.create_lead(tenant["id"], payload)
        return self._send_json(201, {"ok": True, "event_id": event_id, "lead": lead})

    def _handle_webhook_leads(self, tenant_id: str) -> None:
        ip = self._client_ip()
        ok_ip, retry = self.server.rate_limiter.check(f"wh-leads:ip:{ip}", 30, 60)
        if not ok_ip:
            return self._send_json(429, {"ok": False, "error": "Rate limit exceeded."}, {"Retry-After": str(retry)})

        tenant = self.server.db.get_tenant(tenant_id) if tenant_id else None
        if not tenant:
            return self._send_json(401, {"ok": False, "error": "Unauthorized webhook target."})

        raw = self._read_body(MAX_JSON_BYTES)
        if raw is None:
            return

        ts_hdr = self.headers.get("X-Swift-Timestamp")
        ev_hdr = self.headers.get("X-Swift-Event-Id")
        sig_hdr = self.headers.get("X-Swift-Signature")

        valid, reason = verify_webhook_request(tenant["webhook_secret"], ts_hdr, ev_hdr, sig_hdr, raw)
        if not valid:
            return self._send_json(401, {"ok": False, "error": reason})

        try:
            payload = json.loads(raw.decode("utf-8"))
            if not isinstance(payload, dict):
                return self._send_json(400, {"ok": False, "error": "Expected JSON object."})
        except Exception:
            return self._send_json(400, {"ok": False, "error": "Invalid JSON body."})

        ext_id = sanitize_control_chars(str(payload.get("phone") or payload.get("email") or ip), 80)
        ok_ext, retry_ext = self.server.rate_limiter.check(f"wh-leads:ext:{tenant_id}:{ext_id}", 20, 3600)
        if not ok_ext:
            return self._send_json(429, {"ok": False, "error": "Sender rate limit exceeded."}, {"Retry-After": str(retry_ext)})

        # Atomic anti-replay check -> 409 Conflict if replayed
        is_new = self.server.db.register_webhook_event_atomic(
            tenant["id"],
            ev_hdr or "",
            "leads",
            ip,
            str(payload.get("name") or payload.get("email") or "lead"),
        )
        if not is_new:
            return self._send_json(409, {"ok": False, "error": "Duplicate webhook event (replay rejected)."})

        lead = self.server.db.create_lead(tenant["id"], payload)
        return self._send_json(200, {"ok": True, "lead_id": lead["id"]})

    def _handle_webhook_analytics(self, tenant_id: str) -> None:
        ip = self._client_ip()
        ok_ip, retry = self.server.rate_limiter.check(f"wh-analytics:ip:{ip}", 120, 60)
        if not ok_ip:
            return self._send_json(429, {"ok": False, "error": "Rate limit exceeded."}, {"Retry-After": str(retry)})

        tenant = self.server.db.get_tenant(tenant_id) if tenant_id else None
        if not tenant:
            return self._send_json(401, {"ok": False, "error": "Unauthorized analytics target."})

        raw = self._read_body(32768)
        if raw is None:
            return

        ts_hdr = self.headers.get("X-Swift-Timestamp")
        ev_hdr = self.headers.get("X-Swift-Event-Id")
        sig_hdr = self.headers.get("X-Swift-Signature")

        valid, reason = verify_webhook_request(tenant["analytics_secret"], ts_hdr, ev_hdr, sig_hdr, raw)
        if not valid:
            return self._send_json(401, {"ok": False, "error": reason})

        try:
            payload = json.loads(raw.decode("utf-8"))
            if not isinstance(payload, dict):
                return self._send_json(400, {"ok": False, "error": "Expected JSON object."})
        except Exception:
            return self._send_json(400, {"ok": False, "error": "Invalid JSON body."})

        is_new = self.server.db.register_webhook_event_atomic(
            tenant["id"],
            ev_hdr or "",
            "analytics",
            ip,
            f"{payload.get('event_name', 'pageview')} {payload.get('page_path', '/')}",
        )
        if not is_new:
            return self._send_json(409, {"ok": False, "error": "Duplicate analytics event."})

        visit = self.server.db.record_visit(tenant["id"], payload)
        return self._send_json(200, {"ok": True, "visit_id": visit["id"]})

    # ---------- Internal AI Copilot & Hybrid Voice Handlers ----------

    def _handle_copilot_chat(self) -> None:
        session = self._require_auth(require_csrf=True)
        if not session:
            return
        body = self._read_json()
        if body is None:
            return
        question = str(body.get("question") or "").strip()
        if not question:
            return self._send_json(400, {"ok": False, "error": "Question is required."})
        history = body.get("history") if isinstance(body.get("history"), list) else []
        result = ask_copilot(self.server.db, session["tenant_id"], question, history)
        return self._send_json(200, {"ok": True, **result})

    def _handle_copilot_transcribe(self) -> None:
        session = self._require_auth(require_csrf=True)
        if not session:
            return
        audio = self._read_body(MAX_AUDIO_BYTES)
        if audio is None or len(audio) == 0:
            return self._send_json(400, {"ok": False, "error": "Empty audio payload."})
        ctype = (self.headers.get("Content-Type") or "audio/webm").split(";")[0].strip()
        ext = "wav" if "wav" in ctype else ("mp4" if "mp4" in ctype else "webm")
        ok, text, mode = transcribe_audio_openai(
            self.server.db, session["tenant_id"], audio, f"voice.{ext}", ctype
        )
        return self._send_json(200, {"ok": ok, "text": text if ok else "", "error": "" if ok else text, "mode": mode})

    def _handle_copilot_speak(self) -> None:
        session = self._require_auth(require_csrf=True)
        if not session:
            return
        body = self._read_json()
        if body is None:
            return
        text = str(body.get("text") or "").strip()
        if not text:
            return self._send_json(400, {"ok": False, "error": "Text is required."})
        mp3_bytes, mode = synthesize_speech_openai(self.server.db, session["tenant_id"], text)
        if not mp3_bytes:
            return self._send_json(200, {"ok": False, "mode": mode, "fallback": "browser"})
        return self._send_bytes(200, mp3_bytes, "audio/mpeg", {"X-Swift-Voice-Mode": mode})

    # ---------- Demo Seed Helper ----------

    def _handle_seed_demo(self) -> None:
        session = self._require_auth(require_csrf=True)
        if not session:
            return
        tid = session["tenant_id"]
        sample_leads = [
            {
                "name": "Elena Vance",
                "email": "elena@vanceroofing.com",
                "phone": "+1 (818) 555-0142",
                "company": "Vance Roofing Co.",
                "interest": "Yelp + AI Speed-to-Lead",
                "source": "ai_concierge",
                "status": "qualified",
                "priority": "hot",
                "deal_value": 5500,
                "city": "Burbank, CA",
                "website": "https://vanceroofing.com",
                "utm_source": "yelp",
                "utm_medium": "cpc",
                "utm_campaign": "socal_roofing_partner",
                "message": "Looking to combine Yelp Advertising Partner with 24/7 AI lead response.",
                "ai_summary": "Qualified Burbank roofing contractor spending $4k/mo on Yelp; wants instant AI SMS/chat qualification.",
            },
            {
                "name": "Marcus Chen",
                "email": "mchen@apexkitchens.io",
                "phone": "+1 (310) 555-0188",
                "company": "Apex Kitchen & Bath",
                "interest": "AI Growth Audit + Discovery Call",
                "source": "ai_audit",
                "status": "proposal",
                "priority": "hot",
                "deal_value": 7200,
                "city": "Los Angeles, CA",
                "website": "https://apexkitchens.io",
                "utm_source": "google",
                "utm_medium": "cpc",
                "utm_campaign": "la_remodeling_ppc",
                "message": "AI Audit Score 68/100. Wants landing page overhaul + Google PPC + AI concierge.",
                "ai_summary": "High-ticket remodeling firm in LA. Audit flagged slow mobile page and zero instant lead follow-up.",
            },
            {
                "name": "Sofia Morales",
                "email": "sofia@luminaesthetics.com",
                "phone": "+1 (424) 555-0133",
                "company": "Lumina MedSpa",
                "interest": "Meta Ads & Lead Generation",
                "source": "contact_form",
                "status": "new",
                "priority": "warm",
                "deal_value": 3800,
                "city": "Santa Monica, CA",
                "utm_source": "meta",
                "utm_medium": "paid_social",
                "utm_campaign": "medspa_growth_q4",
                "message": "Interested in Meta Ads + automated booking reminders for new patients.",
                "ai_summary": "Santa Monica MedSpa inquiring about Meta lead generation and AI follow-up.",
            },
            {
                "name": "David Kowalski",
                "email": "david@sunlinepavers.com",
                "phone": "+1 (626) 555-0164",
                "company": "Sunline Pavers & Hardscape",
                "interest": "Google PPC & Conversion Landing Pages",
                "source": "contact_form",
                "status": "won",
                "priority": "hot",
                "deal_value": 6400,
                "city": "Pasadena, CA",
                "utm_source": "google",
                "utm_medium": "organic",
                "utm_campaign": "brand_search",
                "message": "Signed 6-month retainer for Astro landings + Google PPC + Yelp.",
                "ai_summary": "Closed-won hardscape client on full-funnel performance + AI Speed-to-Lead package.",
            },
        ]
        created = [self.server.db.create_lead(tid, item) for item in sample_leads]
        self.server.db.create_task(
            tid,
            {
                "lead_id": created[0]["id"],
                "title": "Send Yelp + AI Speed-to-Lead proposal to Vance Roofing",
                "due_date": time.strftime("%Y-%m-%d", time.gmtime(time.time() + 86400)),
                "assignee": session["full_name"] or session["username"],
            },
        )
        self.server.db.create_task(
            tid,
            {
                "lead_id": created[2]["id"],
                "title": "Call Sofia Morales (Lumina MedSpa) for Discovery Call",
                "due_date": time.strftime("%Y-%m-%d", time.gmtime()),
                "assignee": session["full_name"] or session["username"],
            },
        )
        sample_visits = [
            {"visitor_id": "v101", "session_id": "s101", "page_path": "/", "referrer_domain": "google.com", "utm_source": "google", "utm_campaign": "la_remodeling_ppc", "dwell_seconds": 148, "scroll_depth": 92, "event_name": "pageview", "device_type": "desktop", "browser": "Chrome", "os": "Windows", "country": "US", "city": "Los Angeles"},
            {"visitor_id": "v101", "session_id": "s101", "page_path": "/", "referrer_domain": "google.com", "utm_source": "google", "utm_campaign": "la_remodeling_ppc", "dwell_seconds": 148, "scroll_depth": 92, "event_name": "ai_audit_submit", "cta_label": "Generate Free AI Audit", "device_type": "desktop", "browser": "Chrome", "os": "Windows", "country": "US", "city": "Los Angeles"},
            {"visitor_id": "v102", "session_id": "s102", "page_path": "/", "referrer_domain": "yelp.com", "utm_source": "yelp", "utm_campaign": "socal_roofing_partner", "dwell_seconds": 215, "scroll_depth": 100, "event_name": "pageview", "device_type": "mobile", "browser": "Safari", "os": "iOS", "country": "US", "city": "Burbank"},
            {"visitor_id": "v102", "session_id": "s102", "page_path": "/", "referrer_domain": "yelp.com", "utm_source": "yelp", "utm_campaign": "socal_roofing_partner", "dwell_seconds": 215, "scroll_depth": 100, "event_name": "ai_concierge_open", "cta_label": "Ask Swift AI", "device_type": "mobile", "browser": "Safari", "os": "iOS", "country": "US", "city": "Burbank"},
            {"visitor_id": "v103", "session_id": "s103", "page_path": "/", "referrer_domain": "instagram.com", "utm_source": "meta", "utm_campaign": "medspa_growth_q4", "dwell_seconds": 84, "scroll_depth": 68, "event_name": "pageview", "device_type": "mobile", "browser": "Chrome", "os": "Android", "country": "US", "city": "Santa Monica"},
            {"visitor_id": "v104", "session_id": "s104", "page_path": "/", "referrer_domain": "Direct", "utm_source": "", "utm_campaign": "", "dwell_seconds": 112, "scroll_depth": 80, "event_name": "pageview", "device_type": "desktop", "browser": "Edge", "os": "macOS", "country": "US", "city": "Pasadena"},
        ]
        for v in sample_visits:
            self.server.db.record_visit(tid, v)

        return self._send_json(201, {"ok": True, "created_leads": len(created), "created_visits": len(sample_visits)})

    # ---------- Static Frontend ----------

    def _serve_static(self, path: str) -> None:
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        candidate = (PUBLIC_DIR / rel).resolve()
        if not str(candidate).startswith(str(PUBLIC_DIR.resolve())) or not candidate.is_file():
            candidate = PUBLIC_DIR / "index.html"
        if not candidate.is_file():
            return self._send_json(404, {"ok": False, "error": "UI not found."})
        ctype, _ = mimetypes.guess_type(str(candidate))
        content_type = ctype or "application/octet-stream"
        if content_type.startswith("text/") or content_type == "application/javascript":
            content_type += "; charset=utf-8"
        return self._send_bytes(200, candidate.read_bytes(), content_type)


def create_app_server(host: str = "127.0.0.1", port: int = 8090, db_path: Optional[str] = None) -> SwiftCRMServer:
    resolved_db = db_path or os.environ.get("CRM_DB_PATH", str(BASE_DIR / "data" / "swift_crm.sqlite3"))
    db = CRMDatabase(resolved_db)
    db.ensure_default_tenant()
    db.ensure_env_admin()
    validate_production_config(has_admin_user=db.count_users() > 0)
    return SwiftCRMServer((host, port), db)


if __name__ == "__main__":
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8090"))
    srv = create_app_server(host=host, port=port)
    print(f"[swift-crm] Listening on http://{host}:{port} (ENV={os.environ.get('ENV', 'development')})")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
