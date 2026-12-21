"""Mandatory OWASP security & functional test suite for Swift Mini-CRM."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from copilot import validate_copilot_response
from db import CRMDatabase
from security import (
    PBKDF2_ITERATIONS,
    compute_webhook_signature,
    hash_password,
    validate_production_config,
    verify_password,
)
from server import SwiftCRMServer


def _req(
    url: str,
    method: str = "GET",
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read()
    except urllib.error.HTTPError as err:
        try:
            return err.code, {k.lower(): v for k, v in err.headers.items()}, err.read()
        finally:
            err.close()


class SwiftCRMSecurityAndFunctionalTests(unittest.TestCase):
    def setUp(self) -> None:
        os.environ["QUIET_LOGS"] = "1"
        os.environ["ENV"] = "development"
        os.environ["ALLOW_SETUP"] = "0"
        os.environ["TRUSTED_PROXIES"] = ""
        os.environ["OPENAI_API_KEY"] = ""
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self.tmpdir.name) / "test.sqlite3")
        self.db = CRMDatabase(self.db_path)
        self.t1 = self.db.ensure_default_tenant("tenant-a", "Swift A", "a.example.com")
        self.t2 = self.db.ensure_default_tenant("tenant-b", "Swift B", "b.example.com")
        self.db.create_user("tenant-a", "admin_a", "StrongPass_Alpha_2026!", role="tenant_admin", full_name="Admin A")
        self.db.create_user("tenant-b", "admin_b", "StrongPass_Bravo_2026!", role="tenant_admin", full_name="Admin B")

        self.server = SwiftCRMServer(("127.0.0.1", 0), self.db)
        self.port = self.server.server_port
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.tmpdir.cleanup()

    def _login(self, username: str, password: str) -> tuple[str, str]:
        status, headers, raw = _req(
            f"{self.base}/api/auth/login",
            method="POST",
            body=json.dumps({"username": username, "password": password}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        cookie = headers.get("set-cookie", "").split(";", 1)[0]
        csrf = json.loads(raw.decode("utf-8"))["csrfToken"]
        return cookie, csrf

    # 1. Unauthenticated access -> 401 + security headers
    def test_01_unauthenticated_401_and_security_headers(self) -> None:
        status, headers, _ = _req(f"{self.base}/api/leads")
        self.assertEqual(status, 401)
        self.assertIn("default-src 'self'", headers.get("content-security-policy", ""))
        self.assertEqual(headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(headers.get("x-frame-options"), "DENY")
        self.assertEqual(headers.get("referrer-policy"), "no-referrer")
        self.assertIn("camera=()", headers.get("permissions-policy", ""))

    # 2. PBKDF2 >= 600,000 iterations & min 12 chars
    def test_02_pbkdf2_iterations_and_password_policy(self) -> None:
        with self.assertRaises(ValueError):
            hash_password("short123")
        pw_hash = hash_password("VeryStrongPassword#2026")
        scheme, iter_str, _, _ = pw_hash.split("$", 3)
        self.assertEqual(scheme, "pbkdf2_sha256")
        self.assertGreaterEqual(int(iter_str), PBKDF2_ITERATIONS)
        self.assertTrue(verify_password("VeryStrongPassword#2026", pw_hash))
        self.assertFalse(verify_password("WrongPassword#2026", pw_hash))

    # 3. Mutations & logout without X-CSRF-Token -> 403
    def test_03_csrf_required_on_mutations_and_logout(self) -> None:
        cookie, csrf = self._login("admin_a", "StrongPass_Alpha_2026!")

        st1, _, _ = _req(
            f"{self.base}/api/leads",
            method="POST",
            body=json.dumps({"name": "No CSRF Lead"}).encode("utf-8"),
            headers={"Content-Type": "application/json", "Cookie": cookie},
        )
        self.assertEqual(st1, 403)

        st2, _, _ = _req(
            f"{self.base}/api/auth/logout",
            method="POST",
            headers={"Cookie": cookie},
        )
        self.assertEqual(st2, 403)

        # With CSRF succeeds
        st3, _, _ = _req(
            f"{self.base}/api/auth/logout",
            method="POST",
            headers={"Cookie": cookie, "X-CSRF-Token": csrf},
        )
        self.assertEqual(st3, 200)

    # 4. Multi-tenant isolation in DB & API
    def test_04_multi_tenant_isolation(self) -> None:
        with self.assertRaises(ValueError):
            self.db.list_leads("")
        with self.assertRaises(ValueError):
            self.db.get_lead("", "any-id")

        lead_b = self.db.create_lead("tenant-b", {"name": "Tenant B Secret Lead", "email": "b@example.com"})
        cookie_a, csrf_a = self._login("admin_a", "StrongPass_Alpha_2026!")

        st_get, _, _ = _req(f"{self.base}/api/leads/{lead_b['id']}", headers={"Cookie": cookie_a})
        self.assertEqual(st_get, 404)

        st_patch, _, _ = _req(
            f"{self.base}/api/leads/{lead_b['id']}",
            method="PATCH",
            body=json.dumps({"status": "won"}).encode("utf-8"),
            headers={"Content-Type": "application/json", "Cookie": cookie_a, "X-CSRF-Token": csrf_a},
        )
        self.assertEqual(st_patch, 404)

        st_note, _, _ = _req(
            f"{self.base}/api/leads/{lead_b['id']}/notes",
            method="POST",
            body=json.dumps({"body": "Sneaky note"}).encode("utf-8"),
            headers={"Content-Type": "application/json", "Cookie": cookie_a, "X-CSRF-Token": csrf_a},
        )
        self.assertEqual(st_note, 404)

    # 5. Webhook signature, expired timestamp -> 401, valid -> 200, replay -> 409
    def test_05_webhook_hmac_and_anti_replay(self) -> None:
        url = f"{self.base}/api/webhook/leads/tenant-a"
        payload = json.dumps({"name": "Signed Lead", "email": "signed@example.com", "source": "contact_form"}).encode("utf-8")

        # Unsigned -> 401
        st_unsigned, _, _ = _req(url, method="POST", body=payload, headers={"Content-Type": "application/json"})
        self.assertEqual(st_unsigned, 401)

        # Expired (>5 min) -> 401
        old_ts = str(int(time.time()) - 600)
        old_ev = "ev_expired_1"
        old_sig = compute_webhook_signature(self.t1["webhook_secret"], old_ts, old_ev, payload)
        st_old, _, _ = _req(
            url,
            method="POST",
            body=payload,
            headers={
                "Content-Type": "application/json",
                "X-Swift-Timestamp": old_ts,
                "X-Swift-Event-Id": old_ev,
                "X-Swift-Signature": old_sig,
            },
        )
        self.assertEqual(st_old, 401)

        # Valid -> 200
        now_ts = str(int(time.time()))
        ev_id = "ev_valid_1"
        sig = compute_webhook_signature(self.t1["webhook_secret"], now_ts, ev_id, payload)
        valid_headers = {
            "Content-Type": "application/json",
            "X-Swift-Timestamp": now_ts,
            "X-Swift-Event-Id": ev_id,
            "X-Swift-Signature": sig,
        }
        st_ok, _, _ = _req(url, method="POST", body=payload, headers=valid_headers)
        self.assertEqual(st_ok, 200)

        # Replay -> 409 Conflict
        st_replay, _, _ = _req(url, method="POST", body=payload, headers=valid_headers)
        self.assertEqual(st_replay, 409)

    # 6. X-Forwarded-For spoofing does NOT bypass rate limit
    def test_06_xff_spoofing_cannot_bypass_rate_limit(self) -> None:
        statuses = []
        for i in range(6):
            st, _, _ = _req(
                f"{self.base}/api/auth/login",
                method="POST",
                body=json.dumps({"username": f"user_{i}", "password": "wrongpassword123"}).encode("utf-8"),
                headers={
                    "Content-Type": "application/json",
                    "X-Forwarded-For": f"203.0.113.{i + 1}",
                },
            )
            statuses.append(st)
        self.assertEqual(statuses[-1], 429)

    # 7. Atomic AI quota concurrency: 10 threads against cap 3 -> exactly 3 approved, 7 rejected
    def test_07_atomic_ai_quota_concurrency(self) -> None:
        results: list[bool] = []
        lock = threading.Lock()

        def worker() -> None:
            ok, _ = self.db.reserve_ai_quota("tenant-a", global_daily_cap=100, tenant_daily_cap=3)
            with lock:
                results.append(ok)

        threads = [threading.Thread(target=worker) for _ in range(10)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        self.assertEqual(results.count(True), 3)
        self.assertEqual(results.count(False), 7)

    # 8. Local validation of LLM output
    def test_08_local_llm_output_validation(self) -> None:
        malformed = {
            "reply": "Hello\x00\x07World" + ("x" * 2000),
            "suggestedTab": "evil_tab_injection",
            "suggestedPrompts": ["Ok\x00Prompt", 12345, "Third", "FourthIgnored"],
        }
        cleaned = validate_copilot_response(malformed)
        self.assertNotIn("\x00", cleaned["reply"])
        self.assertLessEqual(len(cleaned["reply"]), 1600)
        self.assertEqual(cleaned["suggestedTab"], "")
        self.assertEqual(len(cleaned["suggestedPrompts"]), 3)

    # 9. Fail-closed in production
    def test_09_production_fail_closed(self) -> None:
        os.environ["ENV"] = "production"
        os.environ["ALLOW_SETUP"] = "1"
        os.environ["PUBLIC_PANEL_URL"] = "https://crm-swift.gdtwo.com"
        with self.assertRaises(RuntimeError):
            validate_production_config(has_admin_user=True)

        os.environ["ALLOW_SETUP"] = "0"
        os.environ["PUBLIC_PANEL_URL"] = "http://insecure.example.com"
        with self.assertRaises(RuntimeError):
            validate_production_config(has_admin_user=True)

        os.environ["PUBLIC_PANEL_URL"] = "https://crm-swift.gdtwo.com"
        with self.assertRaises(RuntimeError):
            validate_production_config(has_admin_user=False)

        # Valid production config passes
        validate_production_config(has_admin_user=True)
        os.environ["ENV"] = "development"

    # 10. End-to-end CRM Export (CSV/JSON), Web Analytics Webhook, and Copilot
    def test_10_crm_export_web_analytics_and_copilot(self) -> None:
        cookie, csrf = self._login("admin_a", "StrongPass_Alpha_2026!")

        # Create lead
        st_c, _, raw_c = _req(
            f"{self.base}/api/leads",
            method="POST",
            body=json.dumps({"name": "Maria Lopez", "email": "maria@example.com", "company": "Lopez Roofs", "deal_value": 5000}).encode("utf-8"),
            headers={"Content-Type": "application/json", "Cookie": cookie, "X-CSRF-Token": csrf},
        )
        self.assertEqual(st_c, 201)

        # Export CSV
        st_csv, h_csv, body_csv = _req(f"{self.base}/api/leads/export?format=csv", headers={"Cookie": cookie})
        self.assertEqual(st_csv, 200)
        self.assertIn("text/csv", h_csv.get("content-type", ""))
        self.assertIn("Maria Lopez", body_csv.decode("utf-8"))

        # Signed Web Analytics event
        visit_payload = json.dumps({
            "visitor_id": "v_99",
            "session_id": "s_99",
            "page_path": "/",
            "referrer_domain": "google.com",
            "utm_source": "google",
            "dwell_seconds": 135,
            "scroll_depth": 88,
            "event_name": "pageview",
            "device_type": "desktop",
        }).encode("utf-8")
        ts = str(int(time.time()))
        ev = "ev_visit_99"
        sig = compute_webhook_signature(self.t1["analytics_secret"], ts, ev, visit_payload)
        st_v, _, _ = _req(
            f"{self.base}/api/webhook/analytics/tenant-a",
            method="POST",
            body=visit_payload,
            headers={
                "Content-Type": "application/json",
                "X-Swift-Timestamp": ts,
                "X-Swift-Event-Id": ev,
                "X-Swift-Signature": sig,
            },
        )
        self.assertEqual(st_v, 200)

        # Copilot CRM-only query
        st_ai, _, raw_ai = _req(
            f"{self.base}/api/copilot/chat",
            method="POST",
            body=json.dumps({"question": "Resumen de visitas al sitio y permanencia"}).encode("utf-8"),
            headers={"Content-Type": "application/json", "Cookie": cookie, "X-CSRF-Token": csrf},
        )
        self.assertEqual(st_ai, 200)
        ai_data = json.loads(raw_ai.decode("utf-8"))
        self.assertTrue(ai_data["ok"])
        self.assertEqual(ai_data["suggestedTab"], "web-analytics")
        self.assertIn("135", ai_data["reply"])


if __name__ == "__main__":
    unittest.main()
