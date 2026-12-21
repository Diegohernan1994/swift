"""Multi-tenant SQLite database layer for Swift Mini-CRM.

Strict rules:
- Every tenant-scoped read/write requires non-empty tenant_id (raises ValueError otherwise).
- Child tables (lead_notes, tasks) always verify tenant ownership via JOIN.
- Webhook replay deduplication and AI quota reservation use BEGIN IMMEDIATE transactions.
- Cross-tenant superadmin queries use explicitly separated admin_* functions.
"""

from __future__ import annotations

from contextlib import contextmanager
import json
import os
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple

from security import (
    generate_token,
    generate_webhook_secret,
    hash_password,
    sanitize_control_chars,
    sanitize_enum,
)

VALID_LEAD_STATUSES = ("new", "contacted", "qualified", "proposal", "won", "lost")
VALID_PRIORITIES = ("hot", "warm", "cold")
VALID_SOURCES = ("contact_form", "ai_concierge", "ai_audit", "manual", "webhook")
VALID_TASK_STATUSES = ("open", "done")


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _utc_today() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _require_tenant(tenant_id: str) -> str:
    if not isinstance(tenant_id, str) or not tenant_id.strip():
        raise ValueError("tenant_id is required for all tenant-scoped DB operations.")
    return tenant_id.strip()


class CRMDatabase:
    def __init__(self, db_path: str) -> None:
        self.db_path = db_path
        Path(db_path).parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._init_schema()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.db_path, timeout=30.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA foreign_keys = ON;")
            conn.execute("PRAGMA journal_mode = WAL;")
            yield conn
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS tenants (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    domain TEXT NOT NULL DEFAULT '',
                    webhook_secret TEXT NOT NULL,
                    analytics_secret TEXT NOT NULL,
                    daily_ai_limit INTEGER NOT NULL DEFAULT 250,
                    daily_token_limit INTEGER NOT NULL DEFAULT 300000,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS users (
                    id TEXT PRIMARY KEY,
                    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
                    username TEXT NOT NULL UNIQUE,
                    full_name TEXT NOT NULL DEFAULT '',
                    role TEXT NOT NULL CHECK(role IN ('superadmin', 'tenant_admin', 'agent')),
                    password_hash TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS sessions (
                    token TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
                    csrf_token TEXT NOT NULL,
                    expires_at INTEGER NOT NULL,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS leads (
                    id TEXT PRIMARY KEY,
                    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
                    name TEXT NOT NULL,
                    email TEXT NOT NULL DEFAULT '',
                    phone TEXT NOT NULL DEFAULT '',
                    company TEXT NOT NULL DEFAULT '',
                    message TEXT NOT NULL DEFAULT '',
                    interest TEXT NOT NULL DEFAULT 'Discovery Call',
                    source TEXT NOT NULL DEFAULT 'contact_form',
                    status TEXT NOT NULL DEFAULT 'new',
                    priority TEXT NOT NULL DEFAULT 'warm',
                    deal_value REAL NOT NULL DEFAULT 0,
                    assigned_to TEXT NOT NULL DEFAULT '',
                    city TEXT NOT NULL DEFAULT '',
                    website TEXT NOT NULL DEFAULT '',
                    ai_summary TEXT NOT NULL DEFAULT '',
                    ai_qualification_json TEXT NOT NULL DEFAULT '{}',
                    page_url TEXT NOT NULL DEFAULT '',
                    page_title TEXT NOT NULL DEFAULT '',
                    utm_source TEXT NOT NULL DEFAULT '',
                    utm_medium TEXT NOT NULL DEFAULT '',
                    utm_campaign TEXT NOT NULL DEFAULT '',
                    utm_content TEXT NOT NULL DEFAULT '',
                    utm_term TEXT NOT NULL DEFAULT '',
                    client_ip TEXT NOT NULL DEFAULT '',
                    user_agent TEXT NOT NULL DEFAULT '',
                    submission_date_time TEXT NOT NULL DEFAULT '',
                    first_contacted_at TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_leads_tenant_created ON leads(tenant_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_leads_tenant_status ON leads(tenant_id, status);

                CREATE TABLE IF NOT EXISTS lead_notes (
                    id TEXT PRIMARY KEY,
                    lead_id TEXT NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
                    author TEXT NOT NULL,
                    body TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_notes_lead ON lead_notes(lead_id, created_at DESC);

                CREATE TABLE IF NOT EXISTS tasks (
                    id TEXT PRIMARY KEY,
                    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
                    lead_id TEXT REFERENCES leads(id) ON DELETE CASCADE,
                    title TEXT NOT NULL,
                    due_date TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'open',
                    assignee TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_tasks_tenant ON tasks(tenant_id, status, due_date);

                CREATE TABLE IF NOT EXISTS site_visits (
                    id TEXT PRIMARY KEY,
                    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
                    visitor_id TEXT NOT NULL,
                    session_id TEXT NOT NULL,
                    page_url TEXT NOT NULL,
                    page_path TEXT NOT NULL,
                    page_title TEXT NOT NULL DEFAULT '',
                    referrer TEXT NOT NULL DEFAULT '',
                    referrer_domain TEXT NOT NULL DEFAULT 'Direct',
                    utm_source TEXT NOT NULL DEFAULT '',
                    utm_medium TEXT NOT NULL DEFAULT '',
                    utm_campaign TEXT NOT NULL DEFAULT '',
                    dwell_seconds INTEGER NOT NULL DEFAULT 0,
                    scroll_depth INTEGER NOT NULL DEFAULT 0,
                    event_name TEXT NOT NULL DEFAULT 'pageview',
                    cta_label TEXT NOT NULL DEFAULT '',
                    device_type TEXT NOT NULL DEFAULT 'desktop',
                    browser TEXT NOT NULL DEFAULT 'Other',
                    os TEXT NOT NULL DEFAULT 'Other',
                    screen_res TEXT NOT NULL DEFAULT '',
                    language TEXT NOT NULL DEFAULT '',
                    country TEXT NOT NULL DEFAULT '',
                    city TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_visits_tenant_created ON site_visits(tenant_id, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_visits_tenant_session ON site_visits(tenant_id, session_id);

                CREATE TABLE IF NOT EXISTS webhook_events (
                    tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
                    event_id TEXT NOT NULL,
                    endpoint_type TEXT NOT NULL,
                    status_code INTEGER NOT NULL DEFAULT 200,
                    source_ip TEXT NOT NULL DEFAULT '',
                    summary TEXT NOT NULL DEFAULT '',
                    received_at TEXT NOT NULL,
                    PRIMARY KEY (tenant_id, event_id)
                );

                CREATE TABLE IF NOT EXISTS ai_usage (
                    usage_date TEXT NOT NULL,
                    tenant_id TEXT NOT NULL,
                    calls_count INTEGER NOT NULL DEFAULT 0,
                    tokens_count INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (usage_date, tenant_id)
                );
                """
            )

    # ---------- Bootstrap & Admin Helpers ----------

    def count_users(self) -> int:
        with self._connect() as conn:
            row = conn.execute("SELECT COUNT(*) AS c FROM users").fetchone()
            return int(row["c"]) if row else 0

    def ensure_default_tenant(
        self,
        tenant_id: str = "swift-main",
        name: str = "Swift Ad Solutions",
        domain: str = "swiftadsolutions.com",
    ) -> Dict[str, Any]:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT * FROM tenants WHERE id = ?", (tenant_id,)).fetchone()
            if row:
                return dict(row)
            now = _utc_now_iso()
            wh_secret = generate_webhook_secret()
            an_secret = generate_webhook_secret()
            conn.execute(
                """
                INSERT INTO tenants (id, name, domain, webhook_secret, analytics_secret, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (tenant_id, name, domain, wh_secret, an_secret, now),
            )
            return dict(conn.execute("SELECT * FROM tenants WHERE id = ?", (tenant_id,)).fetchone())

    def ensure_env_admin(self) -> None:
        admin_user = os.environ.get("ADMIN_USER", "").strip()
        admin_hash = os.environ.get("ADMIN_PASSWORD_HASH", "").strip()
        if not admin_user or not admin_hash:
            return
        tenant = self.ensure_default_tenant()
        with self._lock, self._connect() as conn:
            existing = conn.execute("SELECT id FROM users WHERE username = ?", (admin_user,)).fetchone()
            if existing:
                return
            conn.execute(
                """
                INSERT INTO users (id, tenant_id, username, full_name, role, password_hash, created_at)
                VALUES (?, ?, ?, ?, 'superadmin', ?, ?)
                """,
                (generate_token(12), tenant["id"], admin_user, "Swift Admin", admin_hash, _utc_now_iso()),
            )

    def create_user(
        self,
        tenant_id: str,
        username: str,
        password: str,
        role: str = "tenant_admin",
        full_name: str = "",
    ) -> Dict[str, Any]:
        tid = _require_tenant(tenant_id)
        uname = sanitize_control_chars(username, 80).lower()
        if not uname:
            raise ValueError("Username is required.")
        pw_hash = hash_password(password)
        uid = generate_token(12)
        now = _utc_now_iso()
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO users (id, tenant_id, username, full_name, role, password_hash, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (uid, tid, uname, sanitize_control_chars(full_name or uname, 120), role, pw_hash, now),
            )
            return {
                "id": uid,
                "tenant_id": tid,
                "username": uname,
                "full_name": full_name or uname,
                "role": role,
            }

    def get_user_by_username(self, username: str) -> Optional[Dict[str, Any]]:
        uname = (username or "").strip().lower()
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM users WHERE username = ?", (uname,)).fetchone()
            return dict(row) if row else None

    # ---------- Sessions ----------

    def create_session(self, user_id: str, tenant_id: str, ttl_seconds: int = 86400) -> Dict[str, Any]:
        tid = _require_tenant(tenant_id)
        token = generate_token(32)
        csrf = generate_token(24)
        expires = int(time.time()) + ttl_seconds
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO sessions (token, user_id, tenant_id, csrf_token, expires_at, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (token, user_id, tid, csrf, expires, _utc_now_iso()),
            )
        return {"token": token, "csrf_token": csrf, "expires_at": expires}

    def get_session(self, token: str) -> Optional[Dict[str, Any]]:
        if not token:
            return None
        now = int(time.time())
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT s.token, s.user_id, s.tenant_id, s.csrf_token, s.expires_at,
                       u.username, u.full_name, u.role
                FROM sessions s
                JOIN users u ON u.id = s.user_id
                WHERE s.token = ? AND s.expires_at > ?
                """,
                (token, now),
            ).fetchone()
            return dict(row) if row else None

    def delete_session(self, token: str) -> None:
        if not token:
            return
        with self._lock, self._connect() as conn:
            conn.execute("DELETE FROM sessions WHERE token = ?", (token,))

    # ---------- Tenant & Webhook Secrets ----------

    def get_tenant(self, tenant_id: str) -> Optional[Dict[str, Any]]:
        tid = _require_tenant(tenant_id)
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM tenants WHERE id = ?", (tid,)).fetchone()
            return dict(row) if row else None

    def rotate_webhook_secret(self, tenant_id: str, kind: str = "leads") -> str:
        tid = _require_tenant(tenant_id)
        new_secret = generate_webhook_secret()
        col = "analytics_secret" if kind == "analytics" else "webhook_secret"
        with self._lock, self._connect() as conn:
            conn.execute(f"UPDATE tenants SET {col} = ? WHERE id = ?", (new_secret, tid))
        return new_secret

    def register_webhook_event_atomic(
        self,
        tenant_id: str,
        event_id: str,
        endpoint_type: str,
        source_ip: str = "",
        summary: str = "",
    ) -> bool:
        """Atomically insert (tenant_id, event_id). Returns False if replay (already exists)."""
        tid = _require_tenant(tenant_id)
        with self._lock, self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                existing = conn.execute(
                    "SELECT 1 FROM webhook_events WHERE tenant_id = ? AND event_id = ?",
                    (tid, event_id),
                ).fetchone()
                if existing:
                    conn.execute("ROLLBACK")
                    return False
                conn.execute(
                    """
                    INSERT INTO webhook_events (tenant_id, event_id, endpoint_type, status_code, source_ip, summary, received_at)
                    VALUES (?, ?, ?, 200, ?, ?, ?)
                    """,
                    (
                        tid,
                        sanitize_control_chars(event_id, 128),
                        sanitize_control_chars(endpoint_type, 40),
                        sanitize_control_chars(source_ip, 64),
                        sanitize_control_chars(summary, 240),
                        _utc_now_iso(),
                    ),
                )
                conn.execute("COMMIT")
                return True
            except Exception:
                conn.execute("ROLLBACK")
                raise

    def list_webhook_events(self, tenant_id: str, limit: int = 50) -> List[Dict[str, Any]]:
        tid = _require_tenant(tenant_id)
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT event_id, endpoint_type, status_code, source_ip, summary, received_at
                FROM webhook_events
                WHERE tenant_id = ?
                ORDER BY received_at DESC
                LIMIT ?
                """,
                (tid, max(1, min(limit, 200))),
            ).fetchall()
            return [dict(r) for r in rows]

    # ---------- Leads CRUD (Tenant-Isolated) ----------

    def create_lead(self, tenant_id: str, data: Dict[str, Any]) -> Dict[str, Any]:
        tid = _require_tenant(tenant_id)
        lead_id = generate_token(10)
        now = _utc_now_iso()
        name = sanitize_control_chars(data.get("name") or data.get("full_name") or "Unknown Lead", 140)
        email = sanitize_control_chars(data.get("email") or "", 254)
        phone = sanitize_control_chars(data.get("phone") or "", 40)
        company = sanitize_control_chars(data.get("company") or "", 160)
        message = sanitize_control_chars(data.get("message") or "", 4000)
        interest = sanitize_control_chars(data.get("Interest") or data.get("interest") or "Discovery Call", 160)
        source = sanitize_enum(str(data.get("source") or "contact_form"), VALID_SOURCES, "webhook")
        status = sanitize_enum(str(data.get("status") or "new"), VALID_LEAD_STATUSES, "new")
        priority = sanitize_enum(str(data.get("priority") or ("hot" if source in ("ai_concierge", "ai_audit") else "warm")), VALID_PRIORITIES, "warm")
        try:
            deal_value = max(0.0, min(float(data.get("deal_value") or 0), 10_000_000.0))
        except (TypeError, ValueError):
            deal_value = 0.0

        qual = data.get("ai_qualification")
        if isinstance(qual, dict):
            qual_json = json.dumps(qual)[:4000]
        elif isinstance(qual, str) and qual.strip():
            qual_json = qual.strip()[:4000]
        else:
            qual_json = "{}"

        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO leads (
                    id, tenant_id, name, email, phone, company, message, interest,
                    source, status, priority, deal_value, assigned_to, city, website,
                    ai_summary, ai_qualification_json, page_url, page_title,
                    utm_source, utm_medium, utm_campaign, utm_content, utm_term,
                    client_ip, user_agent, submission_date_time, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    lead_id,
                    tid,
                    name,
                    email,
                    phone,
                    company,
                    message,
                    interest,
                    source,
                    status,
                    priority,
                    deal_value,
                    sanitize_control_chars(data.get("assigned_to") or "", 80),
                    sanitize_control_chars(data.get("city") or "", 120),
                    sanitize_control_chars(data.get("website") or "", 240),
                    sanitize_control_chars(data.get("ai_summary") or "", 2000),
                    qual_json,
                    sanitize_control_chars(data.get("Url") or data.get("page_url") or data.get("url") or "", 500),
                    sanitize_control_chars(data.get("Title") or data.get("page_title") or data.get("title") or "", 240),
                    sanitize_control_chars(data.get("utm_source") or "", 120),
                    sanitize_control_chars(data.get("utm_medium") or "", 120),
                    sanitize_control_chars(data.get("utm_campaign") or "", 160),
                    sanitize_control_chars(data.get("utm_content") or "", 160),
                    sanitize_control_chars(data.get("utm_term") or "", 160),
                    sanitize_control_chars(data.get("client_ip") or "", 64),
                    sanitize_control_chars(data.get("user_agent") or "", 300),
                    sanitize_control_chars(data.get("submission_date_time") or now, 80),
                    now,
                    now,
                ),
            )
        return self.get_lead(tid, lead_id)  # type: ignore[return-value]

    def list_leads(
        self,
        tenant_id: str,
        status: str = "",
        source: str = "",
        priority: str = "",
        search: str = "",
        limit: int = 200,
    ) -> List[Dict[str, Any]]:
        tid = _require_tenant(tenant_id)
        where = ["tenant_id = ?"]
        params: List[Any] = [tid]
        if status and status in VALID_LEAD_STATUSES:
            where.append("status = ?")
            params.append(status)
        if source and source in VALID_SOURCES:
            where.append("source = ?")
            params.append(source)
        if priority and priority in VALID_PRIORITIES:
            where.append("priority = ?")
            params.append(priority)
        if search.strip():
            like = f"%{search.strip()}%"
            where.append(
                "(name LIKE ? OR email LIKE ? OR phone LIKE ? OR company LIKE ? OR interest LIKE ? OR message LIKE ? OR utm_campaign LIKE ?)"
            )
            params.extend([like] * 7)
        params.append(max(1, min(limit, 1000)))
        sql = f"SELECT * FROM leads WHERE {' AND '.join(where)} ORDER BY created_at DESC LIMIT ?"
        with self._connect() as conn:
            return [dict(r) for r in conn.execute(sql, params).fetchall()]

    def get_lead(self, tenant_id: str, lead_id: str) -> Optional[Dict[str, Any]]:
        tid = _require_tenant(tenant_id)
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM leads WHERE id = ? AND tenant_id = ?",
                (lead_id, tid),
            ).fetchone()
            if not row:
                return None
            lead = dict(row)
            notes = conn.execute(
                """
                SELECT n.id, n.author, n.body, n.created_at
                FROM lead_notes n
                JOIN leads l ON l.id = n.lead_id
                WHERE n.lead_id = ? AND l.tenant_id = ?
                ORDER BY n.created_at DESC
                """,
                (lead_id, tid),
            ).fetchall()
            tasks = conn.execute(
                """
                SELECT id, title, due_date, status, assignee, created_at
                FROM tasks
                WHERE lead_id = ? AND tenant_id = ?
                ORDER BY created_at DESC
                """,
                (lead_id, tid),
            ).fetchall()
            lead["notes"] = [dict(n) for n in notes]
            lead["tasks"] = [dict(t) for t in tasks]
            return lead

    def update_lead(self, tenant_id: str, lead_id: str, patch: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        tid = _require_tenant(tenant_id)
        existing = self.get_lead(tid, lead_id)
        if not existing:
            return None
        updates: List[str] = []
        params: List[Any] = []

        if "status" in patch:
            new_status = sanitize_enum(str(patch["status"]), VALID_LEAD_STATUSES, existing["status"])
            updates.append("status = ?")
            params.append(new_status)
            if new_status != "new" and not existing.get("first_contacted_at"):
                updates.append("first_contacted_at = ?")
                params.append(_utc_now_iso())
        if "priority" in patch:
            updates.append("priority = ?")
            params.append(sanitize_enum(str(patch["priority"]), VALID_PRIORITIES, existing["priority"]))
        if "deal_value" in patch:
            try:
                val = max(0.0, min(float(patch["deal_value"]), 10_000_000.0))
                updates.append("deal_value = ?")
                params.append(val)
            except (TypeError, ValueError):
                pass
        for field, max_len in (
            ("name", 140),
            ("email", 254),
            ("phone", 40),
            ("company", 160),
            ("interest", 160),
            ("assigned_to", 80),
            ("city", 120),
            ("website", 240),
        ):
            if field in patch:
                updates.append(f"{field} = ?")
                params.append(sanitize_control_chars(str(patch[field]), max_len))

        if not updates:
            return existing

        updates.append("updated_at = ?")
        params.append(_utc_now_iso())
        params.extend([lead_id, tid])
        with self._lock, self._connect() as conn:
            conn.execute(f"UPDATE leads SET {', '.join(updates)} WHERE id = ? AND tenant_id = ?", params)
        return self.get_lead(tid, lead_id)

    def delete_lead(self, tenant_id: str, lead_id: str) -> bool:
        tid = _require_tenant(tenant_id)
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM leads WHERE id = ? AND tenant_id = ?", (lead_id, tid))
            return cur.rowcount > 0

    def add_lead_note(self, tenant_id: str, lead_id: str, author: str, body: str) -> Optional[Dict[str, Any]]:
        tid = _require_tenant(tenant_id)
        clean_body = sanitize_control_chars(body, 2000)
        if not clean_body:
            raise ValueError("Note body is required.")
        with self._lock, self._connect() as conn:
            owner = conn.execute("SELECT id FROM leads WHERE id = ? AND tenant_id = ?", (lead_id, tid)).fetchone()
            if not owner:
                return None
            nid = generate_token(10)
            now = _utc_now_iso()
            conn.execute(
                "INSERT INTO lead_notes (id, lead_id, author, body, created_at) VALUES (?, ?, ?, ?, ?)",
                (nid, lead_id, sanitize_control_chars(author, 80), clean_body, now),
            )
            conn.execute("UPDATE leads SET updated_at = ? WHERE id = ? AND tenant_id = ?", (now, lead_id, tid))
            return {"id": nid, "lead_id": lead_id, "author": author, "body": clean_body, "created_at": now}

    # ---------- Tasks ----------

    def list_tasks(self, tenant_id: str) -> List[Dict[str, Any]]:
        tid = _require_tenant(tenant_id)
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT t.id, t.lead_id, t.title, t.due_date, t.status, t.assignee, t.created_at,
                       COALESCE(l.name, '') AS lead_name, COALESCE(l.company, '') AS lead_company
                FROM tasks t
                LEFT JOIN leads l ON l.id = t.lead_id AND l.tenant_id = t.tenant_id
                WHERE t.tenant_id = ?
                ORDER BY CASE t.status WHEN 'open' THEN 0 ELSE 1 END, t.due_date ASC, t.created_at DESC
                """,
                (tid,),
            ).fetchall()
            return [dict(r) for r in rows]

    def create_task(self, tenant_id: str, data: Dict[str, Any]) -> Dict[str, Any]:
        tid = _require_tenant(tenant_id)
        title = sanitize_control_chars(data.get("title") or "", 240)
        if not title:
            raise ValueError("Task title is required.")
        lead_id = (data.get("lead_id") or "").strip() or None
        with self._lock, self._connect() as conn:
            if lead_id:
                exists = conn.execute("SELECT id FROM leads WHERE id = ? AND tenant_id = ?", (lead_id, tid)).fetchone()
                if not exists:
                    raise ValueError("Lead not found for tenant.")
            task_id = generate_token(10)
            now = _utc_now_iso()
            conn.execute(
                """
                INSERT INTO tasks (id, tenant_id, lead_id, title, due_date, status, assignee, created_at)
                VALUES (?, ?, ?, ?, ?, 'open', ?, ?)
                """,
                (
                    task_id,
                    tid,
                    lead_id,
                    title,
                    sanitize_control_chars(data.get("due_date") or "", 40),
                    sanitize_control_chars(data.get("assignee") or "", 80),
                    now,
                ),
            )
            return {
                "id": task_id,
                "tenant_id": tid,
                "lead_id": lead_id,
                "title": title,
                "due_date": data.get("due_date") or "",
                "status": "open",
                "assignee": data.get("assignee") or "",
                "created_at": now,
            }

    def update_task(self, tenant_id: str, task_id: str, status: str) -> bool:
        tid = _require_tenant(tenant_id)
        clean_status = sanitize_enum(status, VALID_TASK_STATUSES, "open")
        with self._lock, self._connect() as conn:
            cur = conn.execute(
                "UPDATE tasks SET status = ? WHERE id = ? AND tenant_id = ?",
                (clean_status, task_id, tid),
            )
            return cur.rowcount > 0

    # ---------- Web Analytics (Site Visits) ----------

    def record_visit(self, tenant_id: str, data: Dict[str, Any]) -> Dict[str, Any]:
        tid = _require_tenant(tenant_id)
        vid = generate_token(10)
        now = _utc_now_iso()
        dwell = max(0, min(int(data.get("dwell_seconds") or 0), 86400))
        scroll = max(0, min(int(data.get("scroll_depth") or 0), 100))
        ref_domain = sanitize_control_chars(data.get("referrer_domain") or "Direct", 160) or "Direct"
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO site_visits (
                    id, tenant_id, visitor_id, session_id, page_url, page_path, page_title,
                    referrer, referrer_domain, utm_source, utm_medium, utm_campaign,
                    dwell_seconds, scroll_depth, event_name, cta_label, device_type,
                    browser, os, screen_res, language, country, city, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    vid,
                    tid,
                    sanitize_control_chars(data.get("visitor_id") or "anon", 80),
                    sanitize_control_chars(data.get("session_id") or vid, 80),
                    sanitize_control_chars(data.get("page_url") or "/", 500),
                    sanitize_control_chars(data.get("page_path") or "/", 240),
                    sanitize_control_chars(data.get("page_title") or "", 240),
                    sanitize_control_chars(data.get("referrer") or "", 500),
                    ref_domain,
                    sanitize_control_chars(data.get("utm_source") or "", 120),
                    sanitize_control_chars(data.get("utm_medium") or "", 120),
                    sanitize_control_chars(data.get("utm_campaign") or "", 160),
                    dwell,
                    scroll,
                    sanitize_control_chars(data.get("event_name") or "pageview", 60),
                    sanitize_control_chars(data.get("cta_label") or "", 160),
                    sanitize_control_chars(data.get("device_type") or "desktop", 30),
                    sanitize_control_chars(data.get("browser") or "Other", 40),
                    sanitize_control_chars(data.get("os") or "Other", 40),
                    sanitize_control_chars(data.get("screen_res") or "", 30),
                    sanitize_control_chars(data.get("language") or "", 30),
                    sanitize_control_chars(data.get("country") or "", 60),
                    sanitize_control_chars(data.get("city") or "", 80),
                    now,
                ),
            )
        return {"id": vid, "recorded_at": now}

    # ---------- Analytics Aggregations ----------

    def get_crm_analytics(self, tenant_id: str, days: int = 30) -> Dict[str, Any]:
        tid = _require_tenant(tenant_id)
        since = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")
        with self._connect() as conn:
            total = conn.execute("SELECT COUNT(*) AS c FROM leads WHERE tenant_id = ?", (tid,)).fetchone()["c"]
            by_status = {
                r["status"]: {"count": r["c"], "value": float(r["v"] or 0)}
                for r in conn.execute(
                    "SELECT status, COUNT(*) AS c, SUM(deal_value) AS v FROM leads WHERE tenant_id = ? GROUP BY status",
                    (tid,),
                ).fetchall()
            }
            by_source = [
                {"source": r["source"], "count": r["c"]}
                for r in conn.execute(
                    "SELECT source, COUNT(*) AS c FROM leads WHERE tenant_id = ? GROUP BY source ORDER BY c DESC",
                    (tid,),
                ).fetchall()
            ]
            by_interest = [
                {"interest": r["interest"], "count": r["c"]}
                for r in conn.execute(
                    "SELECT interest, COUNT(*) AS c FROM leads WHERE tenant_id = ? GROUP BY interest ORDER BY c DESC LIMIT 8",
                    (tid,),
                ).fetchall()
            ]
            by_campaign = [
                {"utm_source": r["utm_source"] or "Direct", "utm_campaign": r["utm_campaign"] or "—", "count": r["c"]}
                for r in conn.execute(
                    """
                    SELECT utm_source, utm_campaign, COUNT(*) AS c
                    FROM leads WHERE tenant_id = ?
                    GROUP BY utm_source, utm_campaign
                    ORDER BY c DESC LIMIT 10
                    """,
                    (tid,),
                ).fetchall()
            ]
            daily = [
                {"day": r["d"], "count": r["c"]}
                for r in conn.execute(
                    """
                    SELECT substr(created_at, 1, 10) AS d, COUNT(*) AS c
                    FROM leads WHERE tenant_id = ? AND created_at >= ?
                    GROUP BY d ORDER BY d ASC
                    """,
                    (tid, since),
                ).fetchall()
            ]
            pipeline_value = float(
                conn.execute(
                    "SELECT COALESCE(SUM(deal_value), 0) AS v FROM leads WHERE tenant_id = ? AND status NOT IN ('lost')",
                    (tid,),
                ).fetchone()["v"]
            )
            won_value = float(
                conn.execute(
                    "SELECT COALESCE(SUM(deal_value), 0) AS v FROM leads WHERE tenant_id = ? AND status = 'won'",
                    (tid,),
                ).fetchone()["v"]
            )
            open_tasks = conn.execute(
                "SELECT COUNT(*) AS c FROM tasks WHERE tenant_id = ? AND status = 'open'",
                (tid,),
            ).fetchone()["c"]
            won_count = by_status.get("won", {}).get("count", 0)
            qualified_count = (
                by_status.get("qualified", {}).get("count", 0)
                + by_status.get("proposal", {}).get("count", 0)
                + won_count
            )
            conversion_rate = round((won_count / total) * 100, 1) if total else 0.0
            qualification_rate = round((qualified_count / total) * 100, 1) if total else 0.0

        return {
            "total_leads": total,
            "new_leads": by_status.get("new", {}).get("count", 0),
            "qualified_leads": qualified_count,
            "won_leads": won_count,
            "conversion_rate": conversion_rate,
            "qualification_rate": qualification_rate,
            "pipeline_value": pipeline_value,
            "won_value": won_value,
            "open_tasks": open_tasks,
            "by_status": by_status,
            "by_source": by_source,
            "by_interest": by_interest,
            "by_campaign": by_campaign,
            "daily_trend": daily,
        }

    def get_web_analytics(self, tenant_id: str, days: int = 30) -> Dict[str, Any]:
        tid = _require_tenant(tenant_id)
        since = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")
        with self._connect() as conn:
            summary = conn.execute(
                """
                SELECT
                    COUNT(*) AS total_events,
                    SUM(CASE WHEN event_name = 'pageview' THEN 1 ELSE 0 END) AS pageviews,
                    COUNT(DISTINCT visitor_id) AS unique_visitors,
                    COUNT(DISTINCT session_id) AS sessions,
                    COALESCE(AVG(NULLIF(dwell_seconds, 0)), 0) AS avg_dwell,
                    COALESCE(AVG(NULLIF(scroll_depth, 0)), 0) AS avg_scroll
                FROM site_visits
                WHERE tenant_id = ? AND created_at >= ?
                """,
                (tid, since),
            ).fetchone()

            by_origin = [
                {
                    "origin": r["origin"],
                    "visits": r["c"],
                    "avg_dwell": round(float(r["avg_d"] or 0), 1),
                }
                for r in conn.execute(
                    """
                    SELECT
                        CASE WHEN utm_source != '' THEN utm_source ELSE referrer_domain END AS origin,
                        COUNT(*) AS c,
                        AVG(NULLIF(dwell_seconds, 0)) AS avg_d
                    FROM site_visits
                    WHERE tenant_id = ? AND created_at >= ?
                    GROUP BY origin
                    ORDER BY c DESC LIMIT 10
                    """,
                    (tid, since),
                ).fetchall()
            ]
            by_device = [
                {"device": r["device_type"], "count": r["c"]}
                for r in conn.execute(
                    "SELECT device_type, COUNT(*) AS c FROM site_visits WHERE tenant_id = ? AND created_at >= ? GROUP BY device_type ORDER BY c DESC",
                    (tid, since),
                ).fetchall()
            ]
            by_country = [
                {"location": f"{r['city']}, {r['country']}".strip(", ") or "Unknown", "count": r["c"]}
                for r in conn.execute(
                    "SELECT country, city, COUNT(*) AS c FROM site_visits WHERE tenant_id = ? AND created_at >= ? GROUP BY country, city ORDER BY c DESC LIMIT 8",
                    (tid, since),
                ).fetchall()
            ]
            top_pages = [
                {"path": r["page_path"], "visits": r["c"], "avg_dwell": round(float(r["avg_d"] or 0), 1)}
                for r in conn.execute(
                    "SELECT page_path, COUNT(*) AS c, AVG(NULLIF(dwell_seconds, 0)) AS avg_d FROM site_visits WHERE tenant_id = ? AND created_at >= ? GROUP BY page_path ORDER BY c DESC LIMIT 8",
                    (tid, since),
                ).fetchall()
            ]
            cta_events = [
                {"event": r["event_name"], "label": r["cta_label"] or "—", "count": r["c"]}
                for r in conn.execute(
                    "SELECT event_name, cta_label, COUNT(*) AS c FROM site_visits WHERE tenant_id = ? AND created_at >= ? AND event_name != 'pageview' GROUP BY event_name, cta_label ORDER BY c DESC LIMIT 10",
                    (tid, since),
                ).fetchall()
            ]
            daily = [
                {"day": r["d"], "visits": r["c"]}
                for r in conn.execute(
                    "SELECT substr(created_at, 1, 10) AS d, COUNT(*) AS c FROM site_visits WHERE tenant_id = ? AND created_at >= ? GROUP BY d ORDER BY d ASC",
                    (tid, since),
                ).fetchall()
            ]
            recent = [
                dict(r)
                for r in conn.execute(
                    """
                    SELECT page_path, referrer_domain, utm_source, utm_campaign, dwell_seconds,
                           scroll_depth, event_name, cta_label, device_type, browser, os,
                           country, city, created_at
                    FROM site_visits
                    WHERE tenant_id = ?
                    ORDER BY created_at DESC LIMIT 30
                    """,
                    (tid,),
                ).fetchall()
            ]

        return {
            "total_events": int(summary["total_events"] or 0),
            "pageviews": int(summary["pageviews"] or 0),
            "unique_visitors": int(summary["unique_visitors"] or 0),
            "sessions": int(summary["sessions"] or 0),
            "avg_dwell_seconds": round(float(summary["avg_dwell"] or 0), 1),
            "avg_scroll_depth": round(float(summary["avg_scroll"] or 0), 1),
            "by_origin": by_origin,
            "by_device": by_device,
            "by_location": by_country,
            "top_pages": top_pages,
            "cta_events": cta_events,
            "daily_trend": daily,
            "recent_visits": recent,
        }

    # ---------- Atomic AI Quota Reservation (Anti-LLMJacking) ----------

    def reserve_ai_quota(
        self,
        tenant_id: str,
        global_daily_cap: Optional[int] = None,
        tenant_daily_cap: Optional[int] = None,
    ) -> Tuple[bool, str]:
        """Atomically reserve 1 AI API call before making an outbound LLM request."""
        tid = _require_tenant(tenant_id)
        today = _utc_today()
        g_cap = global_daily_cap if global_daily_cap is not None else int(os.environ.get("AI_GLOBAL_DAILY_LIMIT", "1000"))

        with self._lock, self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                t_row = conn.execute(
                    "SELECT daily_ai_limit, daily_token_limit FROM tenants WHERE id = ?",
                    (tid,),
                ).fetchone()
                t_cap = tenant_daily_cap if tenant_daily_cap is not None else (int(t_row["daily_ai_limit"]) if t_row else 250)
                tok_cap = int(t_row["daily_token_limit"]) if t_row else 300000

                u_row = conn.execute(
                    "SELECT calls_count, tokens_count FROM ai_usage WHERE usage_date = ? AND tenant_id = ?",
                    (today, tid),
                ).fetchone()
                current_calls = int(u_row["calls_count"]) if u_row else 0
                current_tokens = int(u_row["tokens_count"]) if u_row else 0

                g_row = conn.execute(
                    "SELECT COALESCE(SUM(calls_count), 0) AS total FROM ai_usage WHERE usage_date = ?",
                    (today,),
                ).fetchone()
                global_calls = int(g_row["total"]) if g_row else 0

                if current_calls >= t_cap:
                    conn.execute("ROLLBACK")
                    return False, "Tenant daily AI call quota reached."
                if global_calls >= g_cap:
                    conn.execute("ROLLBACK")
                    return False, "Global daily AI call quota reached."
                if current_tokens >= tok_cap:
                    conn.execute("ROLLBACK")
                    return False, "Tenant daily AI token quota reached."

                conn.execute(
                    """
                    INSERT INTO ai_usage (usage_date, tenant_id, calls_count, tokens_count)
                    VALUES (?, ?, 1, 0)
                    ON CONFLICT(usage_date, tenant_id) DO UPDATE SET calls_count = calls_count + 1
                    """,
                    (today, tid),
                )
                conn.execute("COMMIT")
                return True, "ok"
            except Exception:
                conn.execute("ROLLBACK")
                raise

    def record_ai_tokens(self, tenant_id: str, total_tokens: int) -> None:
        tid = _require_tenant(tenant_id)
        tokens = max(0, int(total_tokens or 0))
        today = _utc_today()
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO ai_usage (usage_date, tenant_id, calls_count, tokens_count)
                VALUES (?, ?, 0, ?)
                ON CONFLICT(usage_date, tenant_id) DO UPDATE SET tokens_count = tokens_count + ?
                """,
                (today, tid, tokens, tokens),
            )

    # ---------- Explicit Superadmin-Only Cross-Tenant Method ----------

    def admin_get_lead_any_tenant(self, lead_id: str) -> Optional[Dict[str, Any]]:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM leads WHERE id = ?", (lead_id,)).fetchone()
            return dict(row) if row else None
