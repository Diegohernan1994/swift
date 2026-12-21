"""OWASP-grade security primitives for Swift Mini-CRM.

Implements:
- PBKDF2-HMAC-SHA256 (>= 600,000 iterations) with constant-time verification
- HMAC-SHA256 webhook signature with +/- 300s replay window
- Trusted-proxy IP extraction (never blindly trusting X-Forwarded-For)
- Dual sliding-window rate limiting
- Production fail-closed startup validation
- Strict HTTP security headers & CORS allowlist
"""

from __future__ import annotations

import hashlib
import hmac
import os
import re
import secrets
import threading
import time
from typing import Dict, Iterable, List, Optional, Tuple

PBKDF2_ITERATIONS = 600_000
MIN_PASSWORD_LENGTH = 12
WEBHOOK_MAX_SKEW_SECONDS = 300

SECRET_REDACT_PATTERNS = [
    re.compile(r"sk-[A-Za-z0-9_\-]{12,}"),
    re.compile(r"whsec_[A-Za-z0-9_\-]{12,}"),
    re.compile(r"pbkdf2_sha256\$\d+\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+"),
]


def redact_secrets(text: str) -> str:
    out = text or ""
    for pat in SECRET_REDACT_PATTERNS:
        out = pat.sub("[REDACTED]", out)
    return out


def hash_password(password: str, iterations: int = PBKDF2_ITERATIONS) -> str:
    if not isinstance(password, str) or len(password) < MIN_PASSWORD_LENGTH:
        raise ValueError(f"Password must be at least {MIN_PASSWORD_LENGTH} characters.")
    if iterations < PBKDF2_ITERATIONS:
        raise ValueError(f"PBKDF2 iterations must be >= {PBKDF2_ITERATIONS}.")
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
    return f"pbkdf2_sha256${iterations}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        scheme, iter_str, salt_hex, dk_hex = stored_hash.split("$", 3)
        if scheme != "pbkdf2_sha256":
            return False
        iterations = int(iter_str)
        if iterations < PBKDF2_ITERATIONS:
            return False
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(dk_hex)
        actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations)
        return hmac.compare_digest(actual, expected)
    except Exception:
        return False


def generate_token(nbytes: int = 32) -> str:
    return secrets.token_urlsafe(nbytes)


def generate_webhook_secret() -> str:
    return f"whsec_{secrets.token_hex(24)}"


def compute_webhook_signature(secret: str, timestamp: str, event_id: str, raw_body: bytes) -> str:
    prefix = f"{timestamp}.{event_id}.".encode("utf-8")
    mac = hmac.new(secret.encode("utf-8"), prefix + raw_body, hashlib.sha256).hexdigest()
    return f"sha256={mac}"


def verify_webhook_request(
    secret: str,
    timestamp_hdr: Optional[str],
    event_id_hdr: Optional[str],
    signature_hdr: Optional[str],
    raw_body: bytes,
    now_ts: Optional[int] = None,
) -> Tuple[bool, str]:
    if not secret:
        return False, "Webhook secret not configured."
    if not timestamp_hdr or not event_id_hdr or not signature_hdr:
        return False, "Missing required webhook signature headers."
    if len(event_id_hdr) > 128 or not re.match(r"^[A-Za-z0-9._:\-]+$", event_id_hdr):
        return False, "Invalid event ID format."
    try:
        ts = int(timestamp_hdr)
    except ValueError:
        return False, "Invalid webhook timestamp."
    now = int(now_ts if now_ts is not None else time.time())
    if abs(now - ts) > WEBHOOK_MAX_SKEW_SECONDS:
        return False, "Webhook timestamp outside allowed window."
    expected = compute_webhook_signature(secret, timestamp_hdr, event_id_hdr, raw_body)
    if not hmac.compare_digest(expected, signature_hdr.strip()):
        return False, "Invalid webhook signature."
    return True, "ok"


def get_trusted_proxies() -> set[str]:
    raw = os.environ.get("TRUSTED_PROXIES", "").strip()
    if not raw:
        return set()
    return {item.strip() for item in raw.split(",") if item.strip()}


def extract_client_ip(socket_ip: str, headers: Dict[str, str]) -> str:
    trusted = get_trusted_proxies()
    if socket_ip in trusted:
        cf_ip = headers.get("cf-connecting-ip", "").strip()
        if cf_ip:
            return cf_ip
        xff = headers.get("x-forwarded-for", "").strip()
        if xff:
            return xff.split(",")[0].strip()
    return socket_ip or "unknown"


class SlidingWindowRateLimiter:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._hits: Dict[str, List[float]] = {}

    def check(self, key: str, max_requests: int, window_seconds: int) -> Tuple[bool, int]:
        now = time.time()
        cutoff = now - window_seconds
        with self._lock:
            arr = self._hits.get(key)
            if arr is None:
                self._hits[key] = [now]
                return True, 0
            arr = [t for t in arr if t > cutoff]
            if len(arr) >= max_requests:
                self._hits[key] = arr
                retry = max(1, int(window_seconds - (now - arr[0])))
                return False, retry
            arr.append(now)
            self._hits[key] = arr
            if len(self._hits) > 5000:
                stale = [k for k, v in self._hits.items() if not v or v[-1] <= cutoff]
                for k in stale:
                    del self._hits[k]
            return True, 0

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()


def get_allowed_origins() -> List[str]:
    raw = os.environ.get("ALLOWED_ORIGINS", "").strip()
    if not raw:
        return []
    return [o.strip().rstrip("/") for o in raw.split(",") if o.strip()]


def build_security_headers(is_https: bool, origin: Optional[str] = None) -> Dict[str, str]:
    headers: Dict[str, str] = {
        "Content-Security-Policy": (
            "default-src 'self'; "
            "script-src 'self'; "
            "style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data:; "
            "font-src 'self'; "
            "media-src 'self' blob:; "
            "connect-src 'self'; "
            "frame-ancestors 'none'; "
            "base-uri 'self'; "
            "form-action 'self'"
        ),
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        "Permissions-Policy": "camera=(), microphone=(self), geolocation=()",
        "Cache-Control": "no-store",
    }
    if is_https:
        headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"

    if origin:
        clean_origin = origin.strip().rstrip("/")
        allowed = get_allowed_origins()
        if clean_origin in allowed:
            headers["Access-Control-Allow-Origin"] = clean_origin
            headers["Vary"] = "Origin"
            headers["Access-Control-Allow-Credentials"] = "true"
            headers["Access-Control-Allow-Headers"] = "Content-Type, X-CSRF-Token"
            headers["Access-Control-Allow-Methods"] = "GET, POST, PATCH, DELETE, OPTIONS"
    return headers


def validate_production_config(has_admin_user: bool) -> None:
    env = os.environ.get("ENV", "development").strip().lower()
    if env != "production":
        return
    allow_setup = os.environ.get("ALLOW_SETUP", "0").strip()
    if allow_setup == "1":
        raise RuntimeError("Fail-closed: ALLOW_SETUP=1 is forbidden when ENV=production.")
    public_url = os.environ.get("PUBLIC_PANEL_URL", "").strip()
    if not public_url.startswith("https://"):
        raise RuntimeError("Fail-closed: PUBLIC_PANEL_URL must start with https:// in production.")
    if not has_admin_user:
        raise RuntimeError("Fail-closed: At least one admin user must exist in production.")


def sanitize_control_chars(value: str, max_len: int = 2000) -> str:
    cleaned = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", str(value or ""))
    return cleaned.strip()[:max_len]


def sanitize_enum(value: str, allowed: Iterable[str], default: str) -> str:
    val = (value or "").strip().lower()
    return val if val in allowed else default
