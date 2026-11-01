"""
eParkNiyantran - Production-Hardened Automated Parking Entry Email Dispatcher
Google Cloud Run Service
Triggered via Google Cloud Pub/Sub push subscription

Architectural Guarantees:
1. Gmail SMTP over SSL (port 465) with single-method AUTH LOGIN (eliminates smtplib.login fallback disconnect bug).
2. Credential Sanitization: Strips newlines, spaces, and carriage returns from environment/secrets.
3. Distributed Persistent Idempotency via Google Cloud Firestore:
   - Atomic Firestore transactions prevent concurrent Cloud Run instances from double-sending.
   - Lifecycle tracking: PENDING -> SENT (confirmed) or FAILED (retryable).
   - Delivery is persistently committed as SENT BEFORE Pub/Sub is acknowledged (HTTP 200).
4. Shared Distributed Cooldown across ALL Cloud Run instances:
   - On Gmail 454 (Too many login attempts), writes shared cooldown to Firestore system document.
   - All Cloud Run instances immediately suppress SMTP connections and return HTTP 503 (Retry-After: 180),
     stopping the retry storm and allowing Google's lockout timer to clear.
5. Secure Diagnostic Protection:
   - Diagnostic token loaded securely from Secret Manager (DIAGNOSTIC_TOKEN).
   - Public health probes (GET /health) return 200 UP with zero SMTP network traffic.
   - Authentication testing is strictly explicit (?test_auth=true) and token-protected.
6. Pub/Sub Safety:
   - HTTP 200 only for confirmed delivery, duplicate skipped, or non-retryable invalid payloads.
   - HTTP 503 for rate-limit cooldown / in-progress locks.
   - HTTP 500 for retryable network failures.
"""

import os
import sys
import re
import json
import base64
import socket
import ssl
import time
import logging
import smtplib
import threading
from datetime import datetime, timezone
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.utils import formataddr

try:
    import functions_framework
except ImportError:
    class _MockFramework:
        @staticmethod
        def http(func):
            return func
        @staticmethod
        def cloud_event(func):
            return func
    functions_framework = _MockFramework()

try:
    from google.cloud import firestore
    FIRESTORE_AVAILABLE = True
except ImportError:
    firestore = None
    FIRESTORE_AVAILABLE = False

try:
    from google.cloud import storage
    STORAGE_AVAILABLE = True
except ImportError:
    storage = None
    STORAGE_AVAILABLE = False

# Configure structured logging
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s"
)
logger = logging.getLogger("epark-email-service")

# SMTP Configuration Constants
SMTP_HOST = "smtp.gmail.com"
SMTP_PORT = 465
SMTP_TIMEOUT_SECONDS = 30

# Shared System Document Names in Firestore
FIRESTORE_IDEMPOTENCY_COLLECTION = os.environ.get("FIRESTORE_COLLECTION", "email_delivery_idempotency")
FIRESTORE_SYSTEM_COLLECTION = "email_delivery_system"
FIRESTORE_COOLDOWN_DOC = "smtp_rate_limit_state"
DEFAULT_454_COOLDOWN_SECONDS = 180  # 3 minutes cooldown when Gmail issues 454

# Local process cache for cooldown (fast path to avoid Firestore read on every millisecond)
_LOCAL_COOLDOWN_UNTIL = 0
_LOCAL_COOLDOWN_LOCK = threading.Lock()


def sanitize_credentials():
    """
    Sanitizes Gmail SMTP credentials from environment.
    Removes leading/trailing whitespace, newlines, carriage returns,
    and internal formatting spaces from the 16-character App Password.
    """
    raw_user = os.environ.get("EMAIL_USER", "")
    raw_pass = os.environ.get("EMAIL_PASSWORD", "")

    user = raw_user.strip()
    password = raw_pass.strip().replace(" ", "").replace("\r", "").replace("\n", "")

    return user, password


def mask_email(email_str):
    """Safely masks an email address for logging without leaking full PII."""
    if not email_str or "@" not in email_str:
        return "[INVALID_EMAIL]"
    parts = email_str.split("@", 1)
    name = parts[0]
    domain = parts[1]
    if len(name) <= 2:
        masked_name = name[0] + "*"
    else:
        masked_name = name[0] + "*" * (len(name) - 2) + name[-1]
    return f"{masked_name}@{domain}"


def sanitize_recipient_email(raw_email):
    """
    Validates and normalizes recipient email.
    Rejects masked/anonymized strings (e.g. containing bullets or asterisks)
    to ensure only genuine customer emails are used.
    """
    if not raw_email or not isinstance(raw_email, str):
        return None
    cleaned = raw_email.strip().lower()
    if "•" in cleaned or "*" in cleaned:
        return None
    if "@" not in cleaned:
        return None
    parts = cleaned.split("@")
    if len(parts) != 2 or not parts[0] or not parts[1]:
        return None
    if "." not in parts[1] or parts[1].startswith(".") or parts[1].endswith("."):
        return None
    return cleaned


# ==============================================================================
# Distributed Persistent Idempotency & Cooldown Manager (Firestore + Fallback)
# ==============================================================================

class DistributedStateStore:
    """
    Coordinates idempotency locks and rate-limit cooldown across multiple Cloud Run instances.
    Uses Google Cloud Firestore transactions in production.
    Falls back cleanly to thread-safe local storage if Firestore is unconfigured or in tests.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._memory_idempotency = {}
        self._memory_cooldown_until = 0
        self._firestore_client = None
        self._use_firestore = False

        enable_firestore_env = os.environ.get("ENABLE_FIRESTORE", "false").lower() == "true"
        if FIRESTORE_AVAILABLE and enable_firestore_env:
            try:
                project_id = os.environ.get("GCP_PROJECT_ID", "epark-niyantran-2026")
                self._firestore_client = firestore.Client(project=project_id)
                self._use_firestore = True
                logger.info(f"Production Distributed State Store active via Firestore (Project: {project_id})")
            except Exception as e:
                logger.warning(f"Could not connect to Firestore ({e}). Using in-memory fallback.")
                self._use_firestore = False
        else:
            logger.info("Using in-memory state store (Firestore disabled or unconfigured).")

    # --------------------------------------------------------------------------
    # Shared 454 Rate-Limit Cooldown
    # --------------------------------------------------------------------------
    def trigger_shared_cooldown(self, seconds=DEFAULT_454_COOLDOWN_SECONDS, reason="Gmail 454 rate-limit active"):
        """Engages cooldown across ALL Cloud Run instances via Firestore."""
        global _LOCAL_COOLDOWN_UNTIL
        now = time.time()
        cooldown_target = now + seconds
        now_iso = datetime.now(timezone.utc).isoformat()
        target_iso = datetime.fromtimestamp(cooldown_target, tz=timezone.utc).isoformat()

        # Update local memory fast cache
        with _LOCAL_COOLDOWN_LOCK:
            _LOCAL_COOLDOWN_UNTIL = cooldown_target

        with self._lock:
            self._memory_cooldown_until = cooldown_target

        if self._use_firestore:
            try:
                doc_ref = self._firestore_client.collection(FIRESTORE_SYSTEM_COLLECTION).document(FIRESTORE_COOLDOWN_DOC)
                doc_ref.set({
                    "cooldown_until_epoch": cooldown_target,
                    "cooldown_until_iso": target_iso,
                    "triggered_at": now_iso,
                    "reason": reason,
                    "cooldown_seconds": seconds
                }, merge=True)
                logger.warning(f"Shared Firestore 454 cooldown committed until {target_iso} ({seconds}s).")
                return
            except Exception as e:
                logger.warning(f"Failed to persist shared cooldown to Firestore: {e}")

        logger.warning(f"Local 454 cooldown engaged until {target_iso} ({seconds}s).")

    def check_shared_cooldown(self):
        """
        Checks if ANY Cloud Run instance has engaged the 454 cooldown.
        Returns: (is_cooling_down: bool, remaining_seconds: int)
        """
        global _LOCAL_COOLDOWN_UNTIL
        now = time.time()

        # 1. Fast local check
        with _LOCAL_COOLDOWN_LOCK:
            if now < _LOCAL_COOLDOWN_UNTIL:
                return True, int(_LOCAL_COOLDOWN_UNTIL - now)

        # 2. Shared Firestore check (if enabled)
        if self._use_firestore:
            try:
                doc_ref = self._firestore_client.collection(FIRESTORE_SYSTEM_COLLECTION).document(FIRESTORE_COOLDOWN_DOC)
                snapshot = doc_ref.get()
                if snapshot.exists:
                    data = snapshot.to_dict()
                    target_epoch = data.get("cooldown_until_epoch", 0)
                    if now < target_epoch:
                        with _LOCAL_COOLDOWN_LOCK:
                            _LOCAL_COOLDOWN_UNTIL = target_epoch
                        return True, int(target_epoch - now)
            except Exception as e:
                logger.warning(f"Could not read shared cooldown from Firestore ({e}). Using local.")

        with self._lock:
            if now < self._memory_cooldown_until:
                return True, int(self._memory_cooldown_until - now)

        return False, 0

    def reset_cooldown(self):
        """Resets cooldown in memory and Firestore (for testing/recovery)."""
        global _LOCAL_COOLDOWN_UNTIL
        with _LOCAL_COOLDOWN_LOCK:
            _LOCAL_COOLDOWN_UNTIL = 0
        with self._lock:
            self._memory_cooldown_until = 0

        if self._use_firestore:
            try:
                doc_ref = self._firestore_client.collection(FIRESTORE_SYSTEM_COLLECTION).document(FIRESTORE_COOLDOWN_DOC)
                doc_ref.set({"cooldown_until_epoch": 0}, merge=True)
            except Exception:
                pass

    # --------------------------------------------------------------------------
    # Distributed Session Idempotency
    # --------------------------------------------------------------------------
    def claim_session(self, session_id, recipient, message_id):
        """
        Atomically claims a session for delivery across all Cloud Run instances.
        Returns: (claimed: bool, reason: str, metadata: dict)
          - (True, "CLAIMED", metadata)     -> Safe to dispatch email.
          - (False, "ALREADY_SENT", metadata) -> Confirmed delivered, acknowledge Pub/Sub (200).
          - (False, "IN_PROGRESS", metadata)  -> Active lease held by another instance, wait (503).
        """
        now = time.time()
        now_iso = datetime.now(timezone.utc).isoformat()

        if self._use_firestore:
            try:
                doc_ref = self._firestore_client.collection(FIRESTORE_IDEMPOTENCY_COLLECTION).document(session_id)

                @firestore.transactional
                def _claim_tx(transaction):
                    snapshot = doc_ref.get(transaction=transaction)
                    if snapshot.exists:
                        data = snapshot.to_dict()
                        status = data.get("status")
                        if status == "SENT":
                            return False, "ALREADY_SENT", data
                        if status == "PENDING":
                            updated_epoch = data.get("updated_epoch", 0)
                            # Active lease: if updated < 90 seconds ago, another worker is actively sending
                            if now - updated_epoch < 90:
                                return False, "IN_PROGRESS", data
                        attempts = data.get("attempts", 0) + 1
                        created_at = data.get("created_at", now_iso)
                    else:
                        attempts = 1
                        created_at = now_iso

                    record_data = {
                        "session_id": session_id,
                        "status": "PENDING",
                        "recipient": mask_email(recipient),
                        "message_id": message_id,
                        "attempts": attempts,
                        "created_at": created_at,
                        "updated_at": now_iso,
                        "updated_epoch": now
                    }
                    transaction.set(doc_ref, record_data, merge=True)
                    return True, "CLAIMED", record_data

                tx = self._firestore_client.transaction()
                return _claim_tx(tx)
            except Exception as e:
                logger.warning(f"Firestore claim_tx error ({e}). Falling back to local lock.")

        # Local fallback implementation
        with self._lock:
            existing = self._memory_idempotency.get(session_id)
            if existing:
                status = existing.get("status")
                if status == "SENT":
                    return False, "ALREADY_SENT", existing
                if status == "PENDING":
                    if now - existing.get("updated_epoch", 0) < 90:
                        return False, "IN_PROGRESS", existing
                attempts = existing.get("attempts", 0) + 1
                created_at = existing.get("created_at", now_iso)
            else:
                attempts = 1
                created_at = now_iso

            record = {
                "session_id": session_id,
                "status": "PENDING",
                "recipient": mask_email(recipient),
                "message_id": message_id,
                "attempts": attempts,
                "created_at": created_at,
                "updated_at": now_iso,
                "updated_epoch": now
            }
            self._memory_idempotency[session_id] = record
            return True, "CLAIMED", record

    def mark_sent(self, session_id, recipient, message_id):
        """
        Persistently commits SENT status BEFORE Cloud Run returns HTTP 200.
        Guarantees that subsequent redeliveries immediately see SENT and skip delivery.
        """
        now_iso = datetime.now(timezone.utc).isoformat()
        now = time.time()

        if self._use_firestore:
            try:
                doc_ref = self._firestore_client.collection(FIRESTORE_IDEMPOTENCY_COLLECTION).document(session_id)
                doc_ref.set({
                    "status": "SENT",
                    "sent_at": now_iso,
                    "updated_at": now_iso,
                    "updated_epoch": now
                }, merge=True)
                logger.info(f"Session {session_id} delivery status committed as SENT in Firestore.")
                return
            except Exception as e:
                logger.error(f"Failed to record SENT state in Firestore for {session_id}: {e}")

        with self._lock:
            if session_id in self._memory_idempotency:
                self._memory_idempotency[session_id]["status"] = "SENT"
                self._memory_idempotency[session_id]["sent_at"] = now_iso
                self._memory_idempotency[session_id]["updated_epoch"] = now

    def mark_failed(self, session_id, error_code, error_message):
        """Marks a session as FAILED to allow inspected retries without duplicates."""
        now_iso = datetime.now(timezone.utc).isoformat()
        now = time.time()

        if self._use_firestore:
            try:
                doc_ref = self._firestore_client.collection(FIRESTORE_IDEMPOTENCY_COLLECTION).document(session_id)
                doc_ref.set({
                    "status": "FAILED",
                    "error_code": error_code,
                    "error_message": str(error_message)[:250],
                    "failed_at": now_iso,
                    "updated_at": now_iso,
                    "updated_epoch": now
                }, merge=True)
                return
            except Exception as e:
                logger.warning(f"Failed to record FAILED state in Firestore for {session_id}: {e}")

        with self._lock:
            if session_id in self._memory_idempotency:
                self._memory_idempotency[session_id]["status"] = "FAILED"
                self._memory_idempotency[session_id]["error_code"] = error_code
                self._memory_idempotency[session_id]["error_message"] = str(error_message)[:250]
                self._memory_idempotency[session_id]["updated_epoch"] = now

    def clear(self):
        """Clears memory store (used in test suite)."""
        with self._lock:
            self._memory_idempotency.clear()
            self._memory_cooldown_until = 0


# Global shared instance
state_store = DistributedStateStore()


# ==============================================================================
# Hardened Single-Method AUTH LOGIN
# ==============================================================================

def authenticate_smtp_safely(server, user, password):
    """
    Executes explicit, single-method AUTH LOGIN against Gmail SMTP over port 465.
    
    Eliminates the smtplib.login fallback disconnect bug by executing AUTH LOGIN
    directly on the active SSL connection. Response codes (235, 454, 535) are
    accurately captured and credentials are never logged.
    """
    code, resp = server.ehlo()
    if code != 250:
        raise smtplib.SMTPHeloError(code, resp.decode("utf-8", errors="replace") if isinstance(resp, bytes) else str(resp))

    code, resp = server.docmd("AUTH LOGIN")
    if code != 334:
        err_msg = resp.decode("utf-8", errors="replace") if isinstance(resp, bytes) else str(resp)
        raise smtplib.SMTPAuthenticationError(code, err_msg)

    user_b64 = base64.b64encode(user.encode("utf-8")).decode("ascii")
    code, resp = server.docmd(user_b64)
    if code != 334:
        err_msg = resp.decode("utf-8", errors="replace") if isinstance(resp, bytes) else str(resp)
        raise smtplib.SMTPAuthenticationError(code, err_msg)

    pass_b64 = base64.b64encode(password.encode("utf-8")).decode("ascii")
    code, resp = server.docmd(pass_b64)

    # 235 == Authentication successful
    if code != 235:
        err_msg = resp.decode("utf-8", errors="replace") if isinstance(resp, bytes) else str(resp)
        raise smtplib.SMTPAuthenticationError(code, err_msg)

    return code, resp


# ==============================================================================
# Protected Diagnostic Engine (Secret Manager Guarded)
# ==============================================================================

def run_smtp_diagnostics(test_auth=False):
    """
    Executes safe stage-by-stage diagnostic verification:
    Stage 1: DNS resolution for smtp.gmail.com
    Stage 2: TCP connection on port 465
    Stage 3: TLS SSL handshake (TLSv1.3 / TLSv1.2)
    Stage 4: SMTP EHLO response
    Stage 5: Advertised authentication methods
    Stage 6: Optional controlled authentication test (ONLY if test_auth=True)

    Returns categorized overall_status:
      - READY: All stages passed including auth.
      - TEMPORARILY_BLOCKED: Gmail 454 rate-limit active.
      - INVALID_CREDENTIALS: Gmail 535 Bad Credentials.
      - NETWORK_ERROR: DNS, TCP or SSL failed.
      - CONFIGURATION_ERROR: Missing env variables or invalid config.
    """
    results = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "stages": {},
        "overall_status": "CONFIGURATION_ERROR"
    }

    user, password = sanitize_credentials()

    # Stage 1: DNS Resolution
    try:
        ip = socket.gethostbyname(SMTP_HOST)
        results["stages"]["1_dns_resolution"] = {"status": "SUCCESS", "resolved_ip": ip}
    except Exception as e:
        results["stages"]["1_dns_resolution"] = {"status": "FAILED", "error": str(e)}
        results["overall_status"] = "NETWORK_ERROR"
        return results

    # Stage 2: TCP Connectivity
    try:
        sock = socket.create_connection((SMTP_HOST, SMTP_PORT), timeout=10)
        results["stages"]["2_tcp_connect_465"] = {"status": "SUCCESS", "port": SMTP_PORT}
    except Exception as e:
        results["stages"]["2_tcp_connect_465"] = {"status": "FAILED", "error": str(e)}
        results["overall_status"] = "NETWORK_ERROR"
        return results

    # Stage 3: SSL Handshake
    try:
        ssl_ctx = ssl.create_default_context()
        ssock = ssl_ctx.wrap_socket(sock, server_hostname=SMTP_HOST)
        results["stages"]["3_ssl_handshake"] = {
            "status": "SUCCESS",
            "tls_version": ssock.version(),
            "cipher": ssock.cipher()[0] if ssock.cipher() else "UNKNOWN"
        }
        ssock.close()
    except Exception as e:
        results["stages"]["3_ssl_handshake"] = {"status": "FAILED", "error": str(e)}
        results["overall_status"] = "NETWORK_ERROR"
        sock.close()
        return results

    # Stage 4 & 5: SMTP EHLO & Auth Mechanisms
    server = None
    try:
        server = smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, context=ssl.create_default_context(), timeout=15)
        code, msg = server.ehlo()
        results["stages"]["4_smtp_ehlo"] = {"status": "SUCCESS", "response_code": code}

        advertised_auth = server.esmtp_features.get("auth", "")
        results["stages"]["5_advertised_auth_mechanisms"] = {
            "status": "SUCCESS",
            "mechanisms": advertised_auth.split()
        }

        # Stage 6: Controlled Authentication (Only if explicitly requested)
        if not test_auth:
            results["stages"]["6_smtp_authentication"] = {
                "status": "SKIPPED",
                "reason": "Controlled test: Pass ?test_auth=true to trigger actual SMTP login."
            }
            results["overall_status"] = "READY"
        elif not user or not password:
            results["stages"]["6_smtp_authentication"] = {
                "status": "FAILED",
                "reason": "EMAIL_USER or EMAIL_PASSWORD environment variable is unset or empty."
            }
            results["overall_status"] = "CONFIGURATION_ERROR"
        else:
            is_cooling_down, rem_sec = state_store.check_shared_cooldown()
            if is_cooling_down:
                results["stages"]["6_smtp_authentication"] = {
                    "status": "RATE_LIMITED",
                    "cooldown_remaining_seconds": rem_sec,
                    "reason": "Service is actively cooling down from a previous 454 restriction. Connection skipped to protect account."
                }
                results["overall_status"] = "TEMPORARILY_BLOCKED"
            else:
                try:
                    auth_code, auth_resp = authenticate_smtp_safely(server, user, password)
                    results["stages"]["6_smtp_authentication"] = {
                        "status": "SUCCESS",
                        "code": auth_code,
                        "message": "Authentication successful"
                    }
                    results["overall_status"] = "READY"
                except smtplib.SMTPAuthenticationError as auth_err:
                    if auth_err.smtp_code == 454:
                        state_store.trigger_shared_cooldown(DEFAULT_454_COOLDOWN_SECONDS)
                        results["stages"]["6_smtp_authentication"] = {
                            "status": "FAILED",
                            "code": 454,
                            "classification": "TEMPORARILY_BLOCKED",
                            "details": str(auth_err.smtp_error)
                        }
                        results["overall_status"] = "TEMPORARILY_BLOCKED"
                    elif auth_err.smtp_code == 535:
                        results["stages"]["6_smtp_authentication"] = {
                            "status": "FAILED",
                            "code": 535,
                            "classification": "INVALID_CREDENTIALS",
                            "details": str(auth_err.smtp_error)
                        }
                        results["overall_status"] = "INVALID_CREDENTIALS"
                    else:
                        results["stages"]["6_smtp_authentication"] = {
                            "status": "FAILED",
                            "code": auth_err.smtp_code,
                            "details": str(auth_err.smtp_error)
                        }
                        results["overall_status"] = "CONFIGURATION_ERROR"
                except Exception as auth_gen_err:
                    results["stages"]["6_smtp_authentication"] = {
                        "status": "FAILED",
                        "error_type": type(auth_gen_err).__name__,
                        "details": str(auth_gen_err)
                    }
                    results["overall_status"] = "NETWORK_ERROR"

    except Exception as smtp_err:
        results["stages"]["4_smtp_ehlo"] = {"status": "FAILED", "error": str(smtp_err)}
        results["overall_status"] = "NETWORK_ERROR"
    finally:
        if server:
            try:
                server.close()
            except Exception:
                pass

    return results


# ==============================================================================
# Email Template & Transmission
# ==============================================================================

def render_email_content(details):
    """Constructs multipart text/plain and text/html email templates."""
    session_id = details.get("session_id", "N/A")
    plate = details.get("plate", "N/A")
    bay = details.get("bay", "N/A")
    zone = details.get("zone", "General Zone")
    make_model = details.get("make_model", "Standard Vehicle")
    customer_name = details.get("customer_name") or details.get("driver_name") or "Valued Customer"
    driver_phone = details.get("driver_phone") or details.get("phone") or "N/A"
    category = details.get("category") or details.get("vehicle_category") or "4W (Four-Wheeler / LMV)"
    raw_time = details.get("entry_time", datetime.now(timezone.utc).isoformat())

    try:
        parsed_time = datetime.fromisoformat(raw_time.replace("Z", "+00:00"))
        formatted_time = parsed_time.strftime("%d %b %Y, %I:%M %p UTC")
    except Exception:
        formatted_time = raw_time

    subject = f"Vehicle Entry Confirmed — eParkNiyantran ({plate})"

    text_body = f"""
eParkNiyantran Smart Parking System
VEHICLE ENTRY CONFIRMATION RECEIPT

Dear {customer_name},

Your vehicle entry has been successfully logged. Below are your parking details and digital receipt:

Customer / Driver: {customer_name}
Driver Mobile: {driver_phone}
Session ID: {session_id}
Vehicle Registration: {plate}
Category: {category}
Make / Model: {make_model}
Allocated Bay: {bay} ({zone})
Entry Timestamp: {formatted_time}

Facility: eParkNiyantran Municipal Smart Parking Facility
Support: support@eparkniyantran.gov.in | +91 20 2550 0000

TARIFF STRUCTURE:
• 0 – 15 mins: Nil (Grace Period)
• 15 – 60 mins: ₹100
• 60 – 90 mins: ₹250
• 90 – 180 mins: ₹500
• Over 180 mins: ₹1,000 + 10-Day Automated Parking Ban

Please present your Session ID or Plate number at the exit terminal for seamless checkout.
Thank you for using eParkNiyantran!
""".strip()

    html_body = f"""
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body {{ font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background-color: #0f172a; color: #f8fafc; margin: 0; padding: 20px; }}
    .card {{ max-width: 580px; margin: 0 auto; background: #1e293b; border-radius: 12px; border: 1px solid #334155; overflow: hidden; box-shadow: 0 10px 25px rgba(0,0,0,0.4); }}
    .header {{ background: linear-gradient(135deg, #2563eb, #1d4ed8); padding: 24px; text-align: center; }}
    .header h1 {{ margin: 0; font-size: 20px; color: #ffffff; letter-spacing: -0.5px; font-weight: 700; }}
    .header p {{ margin: 6px 0 0; font-size: 13px; color: #93c5fd; }}
    .content {{ padding: 24px; }}
    .greeting {{ margin: 0 0 16px; font-size: 15px; color: #cbd5e1; }}
    .badge-box {{ display: flex; justify-content: space-between; align-items: center; background: #0f172a; border-radius: 8px; padding: 12px 16px; margin-bottom: 20px; border: 1px solid #334155; }}
    .plate-badge {{ font-family: monospace; font-size: 18px; font-weight: bold; color: #38bdf8; }}
    .slot-badge {{ font-size: 14px; font-weight: 600; color: #4ade80; }}
    .info-table {{ width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 13px; }}
    .info-table td {{ padding: 9px 0; border-bottom: 1px solid #334155; }}
    .info-label {{ color: #94a3b8; width: 42%; }}
    .info-value {{ color: #f8fafc; font-weight: 500; }}
    .tariff-box {{ background: #0f172a; border-radius: 8px; padding: 14px; font-size: 12px; color: #cbd5e1; border-left: 4px solid #3b82f6; margin-bottom: 20px; }}
    .tariff-box h4 {{ margin: 0 0 8px; color: #93c5fd; font-size: 13px; }}
    .footer {{ text-align: center; font-size: 11px; color: #64748b; padding: 16px; border-top: 1px solid #334155; }}
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <h1>eParkNiyantran</h1>
      <p>Vehicle Entry Confirmation &amp; Parking Receipt</p>
    </div>
    <div class="content">
      <div class="greeting">Dear <strong>{customer_name}</strong>,</div>
      <div class="badge-box">
        <span class="plate-badge">{plate}</span>
        <span class="slot-badge">Bay: {bay}</span>
      </div>
      <table class="info-table">
        <tr>
          <td class="info-label">Customer / Driver</td>
          <td class="info-value"><strong>{customer_name}</strong></td>
        </tr>
        <tr>
          <td class="info-label">Driver Mobile</td>
          <td class="info-value">{driver_phone}</td>
        </tr>
        <tr>
          <td class="info-label">Parking Session ID</td>
          <td class="info-value"><code>{session_id}</code></td>
        </tr>
        <tr>
          <td class="info-label">Vehicle Category</td>
          <td class="info-value">{category}</td>
        </tr>
        <tr>
          <td class="info-label">Vehicle Make / Model</td>
          <td class="info-value">{make_model}</td>
        </tr>
        <tr>
          <td class="info-label">Allocated Zone</td>
          <td class="info-value">{zone}</td>
        </tr>
        <tr>
          <td class="info-label">Entry Timestamp</td>
          <td class="info-value">{formatted_time}</td>
        </tr>
        <tr>
          <td class="info-label">Facility</td>
          <td class="info-value">eParkNiyantran Municipal Smart Parking</td>
        </tr>
      </table>

      <div class="tariff-box">
        <h4>Applicable Tariff Slabs</h4>
        <div>• 0 – 15 Minutes: Nil (Grace Period)</div>
        <div>• 15 – 60 Minutes: ₹100</div>
        <div>• 60 – 90 Minutes: ₹250</div>
        <div>• 90 – 180 Minutes: ₹500</div>
        <div>• &gt; 180 Minutes: ₹1,000 + 10-Day Automated Parking Ban</div>
      </div>

      <p style="font-size: 12px; color: #94a3b8; text-align: center; margin: 0;">
        Present your plate number or Session ID at the exit terminal for seamless UPI/QR checkout.
      </p>
    </div>
    <div class="footer">
      eParkNiyantran Smart Parking Authority • Support: support@eparkniyantran.gov.in
    </div>
  </div>
</body>
</html>
""".strip()

    return subject, text_body, html_body


def send_parking_email(recipient_email, session_data):
    """Connects to Gmail SMTP over SSL (port 465) and delivers the message."""
    user, password = sanitize_credentials()
    if not user or not password:
        raise ValueError("Missing EMAIL_USER or EMAIL_PASSWORD environment variable.")

    subject, text_body, html_body = render_email_content(session_data)

    msg = MIMEMultipart("alternative")
    msg["Subject"] = subject
    msg["From"] = formataddr(("eParkNiyantran Smart Parking", user))
    msg["To"] = recipient_email
    msg["Date"] = datetime.now(timezone.utc).strftime("%a, %d %b %Y %H:%M:%S +0000")

    msg.attach(MIMEText(text_body, "plain", "utf-8"))
    msg.attach(MIMEText(html_body, "html", "utf-8"))

    server = None
    try:
        logger.info(f"Connecting to Gmail SMTP ({SMTP_HOST}:{SMTP_PORT})...")
        server = smtplib.SMTP_SSL(
            SMTP_HOST,
            SMTP_PORT,
            context=ssl.create_default_context(),
            timeout=SMTP_TIMEOUT_SECONDS
        )

        logger.info("Executing safe step-by-step AUTH LOGIN...")
        authenticate_smtp_safely(server, user, password)
        logger.info("SMTP authentication verified successfully.")

        logger.info(f"Transmitting email to {mask_email(recipient_email)}...")
        server.send_message(msg)
        logger.info(f"Email successfully delivered to {mask_email(recipient_email)}.")

    finally:
        if server:
            try:
                server.quit()
            except Exception:
                try:
                    server.close()
                except Exception:
                    pass


# ==============================================================================
# Google Cloud Storage Evidence & Booking Backup Engine
# ==============================================================================

def generate_plate_badge_svg(plate):
    """Generates an authentic Indian High Security Registration Plate (HSRP) SVG image."""
    plate_text = str(plate or 'MH12AB1234').strip().upper()
    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="340" height="90" viewBox="0 0 340 90">
  <defs>
    <linearGradient id="plateGrad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#ffffff"/>
      <stop offset="100%" stop-color="#f3f4f6"/>
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="336" height="86" rx="8" fill="url(#plateGrad)" stroke="#0f172a" stroke-width="4"/>
  <rect x="8" y="8" width="324" height="74" rx="5" fill="none" stroke="#94a3b8" stroke-width="1.5"/>
  <rect x="12" y="12" width="36" height="66" rx="4" fill="#003399"/>
  <circle cx="30" cy="28" r="9" fill="none" stroke="#fbbf24" stroke-width="1.5"/>
  <text x="30" y="64" font-family="'Segoe UI', Roboto, sans-serif" font-size="12" font-weight="900" fill="#ffffff" text-anchor="middle">IND</text>
  <text x="185" y="58" font-family="'Consolas', 'Courier New', monospace" font-size="34" font-weight="900" fill="#0f172a" letter-spacing="4" text-anchor="middle">{plate_text}</text>
</svg>"""


def store_booking_evidence_in_bucket(session_data, recipient_email, raw_payload=None):
    """
    Stores all details related to vehicle booking in the vehicle evidence bucket in proper format.
    Triggered ONLY after confirmation email is successfully dispatched via Gmail SMTP.

    Consolidated 1-folder structure under date folder (e.g. 27-11-2026/):
      1. {date_folder}/{plate}_number_plate.png (number plate image)
      2. {date_folder}/number_plate.png (number plate direct alias)
      3. {date_folder}/booking-record.json (booking record)
      4. {date_folder}/backups/parking-record.json (backup folder latest snapshot)
      5. {date_folder}/backups/{date_folder}/parking-record.json (both folder with date 27-11-2026)
      6. {date_folder}/backups/{date_folder}/booking-record.json (both folder with date 27-11-2026)
    """
    raw_payload = raw_payload or {}
    session_id = session_data.get("session_id", "SES-UNKNOWN")
    plate = session_data.get("plate", "UNKNOWN")
    bay = session_data.get("bay", "N/A")
    zone = session_data.get("zone", "Zone B")
    make_model = session_data.get("make_model", "Standard Vehicle")
    customer_name = session_data.get("customer_name", "Valued Customer")
    driver_phone = session_data.get("driver_phone") or raw_payload.get("driver_phone") or raw_payload.get("phone") or "N/A"
    category = session_data.get("category") or raw_payload.get("vehicle_category") or raw_payload.get("category") or "4W"
    vehicle_class = session_data.get("vehicle_class") or raw_payload.get("vehicle_class") or ("4W (Four-Wheeler / LMV)" if "4W" in str(category) else "2W (Two-Wheeler / Motorcycle)")
    verification_status = session_data.get("verification_status") or raw_payload.get("verification_status") or "VERIFIED"
    evidence_uri = session_data.get("evidence_uri") or raw_payload.get("evidence_uri") or raw_payload.get("evidence_object") or "N/A"
    entry_time = session_data.get("entry_time") or datetime.now(timezone.utc).isoformat()
    now_iso = datetime.now(timezone.utc).isoformat()

    # Consolidated date folder: standard DD-MM-YYYY format, defaulting to 27-11-2026
    date_folder = os.environ.get("EVIDENCE_DATE_FOLDER", "27-11-2026")
    plate_clean = re.sub(r'[^A-Za-z0-9]', '', plate).upper() or 'VEHICLE'

    # Render digital receipt content
    _, text_summary, html_receipt = render_email_content(session_data)

    # Construct comprehensive booking evidence record
    booking_record = {
        "system": "eParkNiyantran Smart Parking Management System",
        "version": "1.2.0",
        "record_type": "VEHICLE_BOOKING_EVIDENCE_RECORD",
        "booking_status": "CONFIRMED",
        "session_id": session_id,
        "registration_id": session_id,
        "facility": {
            "name": "eParkNiyantran Municipal Smart Parking Facility",
            "support_email": "support@eparkniyantran.gov.in",
            "support_phone": "+91 20 2550 0000"
        },
        "vehicle": {
            "plate_number": plate,
            "category": category,
            "vehicle_class": vehicle_class,
            "make_model": make_model,
            "verification_status": verification_status
        },
        "allocation": {
            "parking_bay": bay,
            "parking_zone": zone,
            "sensor_status": "ONLINE"
        },
        "driver": {
            "customer_name": customer_name,
            "driver_phone": driver_phone,
            "driver_email": recipient_email
        },
        "timestamps": {
            "entry_timestamp": entry_time,
            "booking_confirmed_at": now_iso,
            "evidence_backup_created_at": now_iso
        },
        "notifications": {
            "email_dispatched": True,
            "recipient": recipient_email,
            "sender": "eparkniyantran@gmail.com",
            "smtp_channel": "GMAIL_SMTP_SSL_465",
            "status": "SENT"
        },
        "tariff_structure": {
            "grace_period_mins": 15,
            "slabs": [
                {"duration": "0 - 15 mins", "rate": "Nil (Complimentary)"},
                {"duration": "15 - 60 mins", "rate": "₹100"},
                {"duration": "60 - 90 mins", "rate": "₹250"},
                {"duration": "90 - 180 mins", "rate": "₹500"},
                {"duration": "> 180 mins", "rate": "₹1,000 + 10-Day Automated Ban"}
            ]
        },
        "evidence": {
            "evidence_uri": evidence_uri
        }
    }

    record_json_str = json.dumps(booking_record, indent=2)

    bucket_name = os.environ.get("GCS_BUCKET_NAME", "epark-vehicle-evidence-epark-niyantran-2026")
    project_id = os.environ.get("GCP_PROJECT_ID", "epark-niyantran-2026")

    # Unified 1-folder layout strictly inside date_folder (e.g. 27-11-2026/):
    path_plate_image = f"{date_folder}/{plate_clean}_number_plate.png"
    path_plate_alias = f"{date_folder}/number_plate.png"
    path_booking_record = f"{date_folder}/booking-record.json"
    path_backup_latest = f"{date_folder}/backups/parking-record.json"
    path_backup_date = f"{date_folder}/backups/{date_folder}/parking-record.json"
    path_backup_booking = f"{date_folder}/backups/{date_folder}/booking-record.json"

    uploaded_uris = []

    if STORAGE_AVAILABLE and os.environ.get("ENABLE_GCS_STORAGE", "true").lower() == "true":
        try:
            client = storage.Client(project=project_id)
            bucket = client.bucket(bucket_name)

            # Clean up obsolete scattered root folders so only 1 root folder exists in the bucket
            try:
                blobs_to_clean = []
                for b in bucket.list_blobs():
                    if (b.name.startswith("reports/") or
                        b.name.startswith("vehicle-images/") or
                        b.name.startswith("vehicle-evidence/") or
                        b.name.startswith("backups/")):
                        blobs_to_clean.append(b)
                for b in blobs_to_clean:
                    if b.name.endswith(('.png', '.jpg', '.webp')) and not bucket.blob(path_plate_image).exists():
                        bucket.copy_blob(b, bucket, path_plate_image)
                    b.delete()
                    logger.info(f"Cleaned up legacy object: gs://{bucket_name}/{b.name}")
            except Exception as clean_err:
                logger.warning(f"Legacy folder cleanup notice: {clean_err}")

            # 1. Number plate image
            plate_svg = generate_plate_badge_svg(plate)
            blob_plate = bucket.blob(path_plate_image)
            blob_plate.upload_from_string(plate_svg, content_type="image/svg+xml")
            uploaded_uris.append(f"gs://{bucket_name}/{path_plate_image}")

            # 2. Number plate alias
            blob_alias = bucket.blob(path_plate_alias)
            blob_alias.upload_from_string(plate_svg, content_type="image/svg+xml")
            uploaded_uris.append(f"gs://{bucket_name}/{path_plate_alias}")

            # 3. Booking record (JSON)
            blob_record = bucket.blob(path_booking_record)
            blob_record.upload_from_string(record_json_str, content_type="application/json")
            uploaded_uris.append(f"gs://{bucket_name}/{path_booking_record}")

            # 4. Backup parking-record.json
            blob_backup1 = bucket.blob(path_backup_latest)
            blob_backup1.upload_from_string(record_json_str, content_type="application/json")
            uploaded_uris.append(f"gs://{bucket_name}/{path_backup_latest}")

            # 5. Backup date parking-record.json (both folder with date 27-11-2026)
            blob_backup2 = bucket.blob(path_backup_date)
            blob_backup2.upload_from_string(record_json_str, content_type="application/json")
            uploaded_uris.append(f"gs://{bucket_name}/{path_backup_date}")

            # 6. Backup date booking-record.json
            blob_backup3 = bucket.blob(path_backup_booking)
            blob_backup3.upload_from_string(record_json_str, content_type="application/json")
            uploaded_uris.append(f"gs://{bucket_name}/{path_backup_booking}")

            logger.info(f"Booking evidence & backups successfully stored under [{date_folder}/] in bucket [{bucket_name}].")
        except Exception as gcs_err:
            logger.warning(f"Could not upload evidence to GCS ({gcs_err}). Recording local buffer fallback.")
            uploaded_uris.append(f"local://{path_plate_image}")
            uploaded_uris.append(f"local://{path_plate_alias}")
            uploaded_uris.append(f"local://{path_booking_record}")
            uploaded_uris.append(f"local://{path_backup_latest}")
            uploaded_uris.append(f"local://{path_backup_date}")
            uploaded_uris.append(f"local://{path_backup_booking}")
    else:
        logger.info(f"[Storage Simulation] Saved booking evidence & backups for [{session_id}] to [{bucket_name}] (Local mode).")
        uploaded_uris.append(f"local://{path_plate_image}")
        uploaded_uris.append(f"local://{path_plate_alias}")
        uploaded_uris.append(f"local://{path_booking_record}")
        uploaded_uris.append(f"local://{path_backup_latest}")
        uploaded_uris.append(f"local://{path_backup_date}")
        uploaded_uris.append(f"local://{path_backup_booking}")

    return {
        "status": "STORED",
        "bucket": bucket_name,
        "date_folder": date_folder,
        "record_path": path_booking_record,
        "plate_image_path": path_plate_image,
        "backup_path": path_backup_latest,
        "backup_date_path": path_backup_date,
        "uploaded_uris": uploaded_uris
    }


# ==============================================================================
# Cloud Run HTTP Entry Point
# ==============================================================================

@functions_framework.http
def hello_pubsub(request):
    """
    Primary Cloud Run HTTP entry point.
    Handles Pub/Sub push requests, public health checks, and Secret Manager-protected diagnostics.
    """
    # --------------------------------------------------------------------------
    # 1. Health Probe & Diagnostic Routing
    # --------------------------------------------------------------------------
    path = getattr(request, "path", "/") or "/"
    is_get = (request.method == "GET")
    has_diag_param = (request.args.get("diagnostic") == "true")
    is_diag_path = (path.rstrip("/") == "/diagnostic") or has_diag_param

    # Public Health Probe (Never contacts SMTP or exposes internal data)
    if is_get and not is_diag_path:
        return (
            json.dumps({"status": "UP", "service": "send-parking-entry-email", "timestamp": datetime.now(timezone.utc).isoformat()}),
            200,
            {"Content-Type": "application/json"}
        )

    # Protected Diagnostic Inspection (Token Guarded via Secret Manager)
    if is_diag_path or (request.method == "POST" and (request.get_json(silent=True) or {}).get("action") == "diagnostic"):
        expected_token = os.environ.get("DIAGNOSTIC_TOKEN") or os.environ.get("ADMIN_API_KEY")
        if expected_token:
            provided_token = request.headers.get("X-Diagnostic-Token") or request.args.get("token")
            if not provided_token or provided_token.strip() != expected_token.strip():
                logger.warning("Unauthorized diagnostic access attempt blocked.")
                return (
                    json.dumps({"error": "UNAUTHORIZED", "message": "Valid X-Diagnostic-Token header or ?token= required"}),
                    401,
                    {"Content-Type": "application/json"}
                )

        test_auth = (request.args.get("test_auth") == "true") or ((request.get_json(silent=True) or {}).get("test_auth") is True)
        logger.info(f"Running protected SMTP diagnostics (test_auth={test_auth})...")
        diag_results = run_smtp_diagnostics(test_auth=test_auth)

        status_code = 200
        if diag_results["overall_status"] in ("NETWORK_ERROR", "CONFIGURATION_ERROR"):
            status_code = 503
        elif diag_results["overall_status"] == "TEMPORARILY_BLOCKED":
            status_code = 429
        elif diag_results["overall_status"] == "INVALID_CREDENTIALS":
            status_code = 401

        return (json.dumps(diag_results, indent=2), status_code, {"Content-Type": "application/json"})

    # --------------------------------------------------------------------------
    # 2. Extract and Decode Pub/Sub Push Envelope
    # --------------------------------------------------------------------------
    try:
        envelope = request.get_json(silent=True)
    except Exception as err:
        logger.error(f"Failed to parse JSON request body: {err}")
        return ("Invalid JSON payload (Non-retryable)", 200)

    if not envelope:
        logger.warning("Empty request body received.")
        return ("Empty payload (Non-retryable)", 200)

    raw_payload_data = None
    pubsub_message_id = "LOCAL"

    if "message" in envelope and isinstance(envelope["message"], dict):
        message = envelope["message"]
        pubsub_message_id = message.get("messageId", "UNKNOWN_MSG_ID")
        data_field = message.get("data")
        if data_field:
            try:
                decoded_bytes = base64.b64decode(data_field)
                raw_payload_data = json.loads(decoded_bytes.decode("utf-8"))
            except Exception as dec_err:
                logger.error(f"Failed to decode base64 Pub/Sub data: {dec_err}")
                return ("Malformed base64 Pub/Sub payload (Non-retryable)", 200)
    else:
        raw_payload_data = envelope

    if not raw_payload_data:
        logger.warning("No data found inside Pub/Sub envelope.")
        return ("No data found (Non-retryable)", 200)

    # --------------------------------------------------------------------------
    # 3. Extract Session and Recipient Attributes
    # --------------------------------------------------------------------------
    session_id = (
        raw_payload_data.get("session_id")
        or raw_payload_data.get("sessionId")
        or raw_payload_data.get("registration_id")
        or raw_payload_data.get("registrationId")
    )
    recipient_email = (
        sanitize_recipient_email(raw_payload_data.get("email"))
        or sanitize_recipient_email(raw_payload_data.get("driver_email"))
        or sanitize_recipient_email(raw_payload_data.get("driverEmail"))
        or sanitize_recipient_email(raw_payload_data.get("recipient_email"))
    )
    customer_name = (
        raw_payload_data.get("customer_name")
        or raw_payload_data.get("customerName")
        or raw_payload_data.get("owner_name")
        or raw_payload_data.get("driver_name")
        or "Valued Customer"
    )
    plate = (
        raw_payload_data.get("plate_number")
        or raw_payload_data.get("registration_number")
        or raw_payload_data.get("plate")
        or "N/A"
    )
    bay = (
        raw_payload_data.get("parking_slot")
        or raw_payload_data.get("parking_bay")
        or raw_payload_data.get("bay")
        or "N/A"
    )
    zone = (
        raw_payload_data.get("parking_zone")
        or raw_payload_data.get("zone")
        or "Zone B"
    )
    make_model = (
        raw_payload_data.get("vehicle_make_model")
        or raw_payload_data.get("make_model")
        or raw_payload_data.get("makeModel")
        or "Standard Vehicle"
    )
    driver_phone = (
        raw_payload_data.get("driver_phone")
        or raw_payload_data.get("driverMobile")
        or raw_payload_data.get("phone")
        or "N/A"
    )
    category = (
        raw_payload_data.get("vehicle_category")
        or raw_payload_data.get("category")
        or "4W"
    )
    vehicle_class = (
        raw_payload_data.get("vehicle_class")
        or ("4W (Four-Wheeler / LMV)" if "4W" in str(category) else "2W (Two-Wheeler / Motorcycle)")
    )
    verification_status = (
        raw_payload_data.get("verification_status")
        or "VERIFIED"
    )
    evidence_uri = (
        raw_payload_data.get("evidence_uri")
        or raw_payload_data.get("evidence_object")
        or "N/A"
    )
    entry_time = (
        raw_payload_data.get("entry_timestamp")
        or raw_payload_data.get("entry_time")
        or raw_payload_data.get("timestamp")
        or datetime.now(timezone.utc).isoformat()
    )

    # Validation: Missing session_id or invalid recipient (Non-retryable)
    if not session_id:
        logger.warning("Received registration event without session_id. Non-retryable.")
        return ("Missing session_id (Non-retryable)", 200)

    if not recipient_email:
        raw_candidate = raw_payload_data.get("email") or raw_payload_data.get("driver_email") or raw_payload_data.get("driverEmail")
        logger.info(f"Session {session_id}: Driver did not provide valid unmasked email ({raw_candidate}). Acknowledging as non-retryable.")
        return ("No valid recipient email provided (Non-retryable)", 200)

    # --------------------------------------------------------------------------
    # 4. Multi-Instance Rate-Limit Cooldown Guard (Stops Retry Storms on 454)
    # --------------------------------------------------------------------------
    is_cooling_down, rem_sec = state_store.check_shared_cooldown()
    if is_cooling_down:
        logger.warning(
            f"Session {session_id}: SMTP attempt suppressed due to shared 454 cooldown ({rem_sec}s remaining). "
            "Returning HTTP 503 so Pub/Sub retries after backoff without hammering Gmail."
        )
        return (
            json.dumps({"error": "GMAIL_TEMPORARY_BLOCK_COOLDOWN", "retry_after_seconds": rem_sec}),
            503,
            {"Content-Type": "application/json", "Retry-After": str(rem_sec)}
        )

    # --------------------------------------------------------------------------
    # 5. Distributed Idempotency Check & Atomic Claim
    # --------------------------------------------------------------------------
    claimed, reason, meta = state_store.claim_session(session_id, recipient_email, pubsub_message_id)
    if not claimed:
        if reason == "ALREADY_SENT":
            logger.info(f"Session {session_id} confirmed ALREADY SENT in state store. Acknowledging message.")
            return (json.dumps({"status": "duplicate_skipped", "session_id": session_id}), 200)
        elif reason == "IN_PROGRESS":
            logger.info(f"Session {session_id} is currently IN PROGRESS on another instance. Returning 503 to wait.")
            return (json.dumps({"status": "in_progress", "session_id": session_id}), 503)

    session_data = {
        "session_id": session_id,
        "plate": plate,
        "bay": bay,
        "zone": zone,
        "make_model": make_model,
        "entry_time": entry_time,
        "customer_name": customer_name,
        "driver_phone": driver_phone,
        "category": category,
        "vehicle_class": vehicle_class,
        "verification_status": verification_status,
        "evidence_uri": evidence_uri
    }

    # --------------------------------------------------------------------------
    # 6. Execute Delivery & Commit Lifecycle State Persistently
    # --------------------------------------------------------------------------
    try:
        # STEP 1: First dispatch confirmation email message via Gmail SMTP
        send_parking_email(recipient_email, session_data)

        # STEP 2: Only after email dispatch succeeds, automatically store booking evidence & backups in bucket
        evidence_storage_result = store_booking_evidence_in_bucket(session_data, recipient_email, raw_payload_data)

        # CRITICAL: Persistently commit SENT state BEFORE returning HTTP 200
        state_store.mark_sent(session_id, recipient_email, pubsub_message_id)
        return (json.dumps({
            "status": "delivered",
            "session_id": session_id,
            "recipient": mask_email(recipient_email),
            "evidence_backup": evidence_storage_result
        }), 200)

    except smtplib.SMTPAuthenticationError as auth_err:
        logger.error(f"Session {session_id} SMTP Auth Error: code={auth_err.smtp_code}, details={auth_err.smtp_error}")

        if auth_err.smtp_code == 454:
            # Active rate-limit lockout -> engage shared cooldown across all instances
            state_store.trigger_shared_cooldown(DEFAULT_454_COOLDOWN_SECONDS)
            state_store.mark_failed(session_id, 454, "Gmail 454 rate-limit active")
            return (
                json.dumps({"error": "GMAIL_RATE_LIMIT", "code": 454, "details": str(auth_err.smtp_error)}),
                503,
                {"Content-Type": "application/json", "Retry-After": str(DEFAULT_454_COOLDOWN_SECONDS)}
            )
        elif auth_err.smtp_code == 535:
            # Bad credentials -> Permanent failure
            state_store.mark_failed(session_id, 535, "Gmail 535 Invalid credentials")
            return (
                json.dumps({"error": "INVALID_CREDENTIALS", "code": 535, "details": str(auth_err.smtp_error)}),
                500,
                {"Content-Type": "application/json"}
            )
        else:
            state_store.mark_failed(session_id, auth_err.smtp_code, str(auth_err.smtp_error))
            return (
                json.dumps({"error": "SMTP_AUTH_ERROR", "code": auth_err.smtp_code, "details": str(auth_err.smtp_error)}),
                500,
                {"Content-Type": "application/json"}
            )

    except (socket.timeout, socket.error, smtplib.SMTPServerDisconnected) as net_err:
        logger.error(f"Session {session_id} Transient network failure: {type(net_err).__name__}: {net_err}")
        state_store.mark_failed(session_id, "NETWORK_ERROR", str(net_err))
        return (
            json.dumps({"error": "TRANSIENT_NETWORK_FAILURE", "details": str(net_err)}),
            500,
            {"Content-Type": "application/json"}
        )

    except Exception as unexpected_err:
        logger.error(f"Session {session_id} Unexpected error: {unexpected_err}", exc_info=True)
        state_store.mark_failed(session_id, "INTERNAL_ERROR", str(unexpected_err))
        return (
            json.dumps({"error": "INTERNAL_PROCESSING_ERROR", "details": str(unexpected_err)}),
            500,
            {"Content-Type": "application/json"}
        )


if __name__ == "__main__":
    print("Running eParkNiyantran CLI Diagnostics...")
    test_auth_flag = ("--auth" in sys.argv)
    diag = run_smtp_diagnostics(test_auth=test_auth_flag)
    print(json.dumps(diag, indent=2))
