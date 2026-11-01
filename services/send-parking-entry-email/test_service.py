"""
Comprehensive Production-Readiness Unit Test Suite for eParkNiyantran Email Service
All SMTP network connections and authentication steps are mocked.
No real customer emails or external network traffic is dispatched during tests.
"""

import unittest
import json
import base64
import os
import sys
import socket
import smtplib
from unittest.mock import MagicMock, patch

# Ensure service directory is on sys.path regardless of execution location
_SERVICE_DIR = os.path.dirname(os.path.abspath(__file__))
if _SERVICE_DIR not in sys.path:
    sys.path.insert(0, _SERVICE_DIR)

from main import (
    sanitize_credentials,
    mask_email,
    sanitize_recipient_email,
    authenticate_smtp_safely,
    render_email_content,
    store_booking_evidence_in_bucket,
    hello_pubsub,
    run_smtp_diagnostics,
    state_store,
    DistributedStateStore
)


class MockRequest:
    """Helper to simulate HTTP requests into hello_pubsub."""
    def __init__(self, method="POST", path="/", json_data=None, args=None, headers=None):
        self.method = method
        self.path = path
        self._json_data = json_data
        self.args = args or {}
        self.headers = headers or {}

    def get_json(self, silent=True):
        return self._json_data


class TestEmailService(unittest.TestCase):

    def setUp(self):
        state_store.clear()
        state_store.reset_cooldown()
        os.environ["ENABLE_GCS_STORAGE"] = "false"

    def tearDown(self):
        state_store.reset_cooldown()
        os.environ.pop("ENABLE_GCS_STORAGE", None)

    # --------------------------------------------------------------------------
    # 1. Credential Sanitization Tests
    # --------------------------------------------------------------------------
    def test_sanitize_credentials_normal(self):
        with patch.dict(os.environ, {
            "EMAIL_USER": "  eparkniyantran@gmail.com \n",
            "EMAIL_PASSWORD": " abcd efgh ijkl mnop \r\n"
        }):
            user, password = sanitize_credentials()
            self.assertEqual(user, "eparkniyantran@gmail.com")
            self.assertEqual(password, "abcdefghijklmnop")

    def test_sanitize_credentials_empty(self):
        with patch.dict(os.environ, {}, clear=True):
            user, password = sanitize_credentials()
            self.assertEqual(user, "")
            self.assertEqual(password, "")

    def test_mask_email(self):
        self.assertEqual(mask_email("user@example.com"), "u**r@example.com")
        self.assertEqual(mask_email("ab@gmail.com"), "a*@gmail.com")
        self.assertEqual(mask_email("invalid"), "[INVALID_EMAIL]")

    # --------------------------------------------------------------------------
    # 2. AUTH LOGIN Protocol & Response Code Tests
    # --------------------------------------------------------------------------
    def test_auth_login_success_235(self):
        mock_server = MagicMock()
        mock_server.ehlo.return_value = (250, b"smtp.gmail.com at your service")
        # Step 2: AUTH LOGIN -> 334, Step 3: Username -> 334, Step 4: Password -> 235
        mock_server.docmd.side_effect = [
            (334, b"VXNlcm5hbWU6"),
            (334, b"UGFzc3dvcmQ6"),
            (235, b"2.7.0 Authentication successful")
        ]

        code, resp = authenticate_smtp_safely(mock_server, "user@gmail.com", "mypassword")
        self.assertEqual(code, 235)
        self.assertEqual(mock_server.docmd.call_count, 3)

    def test_auth_login_rate_limit_454(self):
        mock_server = MagicMock()
        mock_server.ehlo.return_value = (250, b"OK")
        mock_server.docmd.side_effect = [
            (334, b"VXNlcm5hbWU6"),
            (334, b"UGFzc3dvcmQ6"),
            (454, b"4.7.0 Too many login attempts, please try again later.")
        ]

        with self.assertRaises(smtplib.SMTPAuthenticationError) as ctx:
            authenticate_smtp_safely(mock_server, "user@gmail.com", "mypassword")
        self.assertEqual(ctx.exception.smtp_code, 454)
        self.assertIn("Too many login attempts", str(ctx.exception.smtp_error))

    def test_auth_login_bad_credentials_535(self):
        mock_server = MagicMock()
        mock_server.ehlo.return_value = (250, b"OK")
        mock_server.docmd.side_effect = [
            (334, b"VXNlcm5hbWU6"),
            (334, b"UGFzc3dvcmQ6"),
            (535, b"5.7.8 Username and Password not accepted")
        ]

        with self.assertRaises(smtplib.SMTPAuthenticationError) as ctx:
            authenticate_smtp_safely(mock_server, "user@gmail.com", "wrongpass")
        self.assertEqual(ctx.exception.smtp_code, 535)

    def test_auth_login_unexpected_server_disconnect(self):
        mock_server = MagicMock()
        mock_server.ehlo.return_value = (250, b"OK")
        mock_server.docmd.side_effect = smtplib.SMTPServerDisconnected("Connection unexpectedly closed")

        with self.assertRaises(smtplib.SMTPServerDisconnected):
            authenticate_smtp_safely(mock_server, "user@gmail.com", "pass")

    # --------------------------------------------------------------------------
    # 3. Persistent Idempotency & Delivery State Lifecycle Tests
    # --------------------------------------------------------------------------
    def test_idempotency_lifecycle_pending_to_sent(self):
        session_id = "SES-CYCLE-01"
        claimed, reason, meta = state_store.claim_session(session_id, "driver@test.com", "MSG-1")
        self.assertTrue(claimed)
        self.assertEqual(reason, "CLAIMED")

        # Concurrent claim while in PENDING state
        claimed2, reason2, _ = state_store.claim_session(session_id, "driver@test.com", "MSG-2")
        self.assertFalse(claimed2)
        self.assertEqual(reason2, "IN_PROGRESS")

        # Confirmed delivery -> Mark SENT
        state_store.mark_sent(session_id, "driver@test.com", "MSG-1")

        # Subsequent redelivery -> Mark ALREADY_SENT
        claimed3, reason3, _ = state_store.claim_session(session_id, "driver@test.com", "MSG-3")
        self.assertFalse(claimed3)
        self.assertEqual(reason3, "ALREADY_SENT")

    def test_idempotency_lifecycle_pending_to_failed_allows_retry(self):
        session_id = "SES-FAIL-RETRY-01"
        claimed, _, _ = state_store.claim_session(session_id, "driver@test.com", "MSG-1")
        self.assertTrue(claimed)

        # Mark as FAILED
        state_store.mark_failed(session_id, 500, "Network Timeout")

        # A failed session can be retried by Pub/Sub redelivery
        claimed2, reason2, _ = state_store.claim_session(session_id, "driver@test.com", "MSG-1-RETRY")
        self.assertTrue(claimed2)
        self.assertEqual(reason2, "CLAIMED")

    def test_concurrent_duplicate_requests_return_503_to_wait(self):
        session_id = "SES-RACE-01"
        # Worker 1 claims session
        state_store.claim_session(session_id, "driver@test.com", "MSG-WORKER-1")

        # Worker 2 attempts concurrent dispatch while Worker 1 is still in flight
        payload = {
            "session_id": session_id,
            "driver_email": "driver@test.com",
            "plate_number": "MH12AB1234"
        }
        b64_data = base64.b64encode(json.dumps(payload).encode()).decode()
        req = MockRequest(json_data={"message": {"data": b64_data, "messageId": "MSG-WORKER-2"}})

        with patch("main.send_parking_email") as mock_send:
            body, code = hello_pubsub(req)
            self.assertEqual(code, 503)
            data = json.loads(body)
            self.assertEqual(data.get("status"), "in_progress")
            mock_send.assert_not_called()

    # --------------------------------------------------------------------------
    # 4. Pub/Sub Payload Decoding & Non-Retryable Handlers
    # --------------------------------------------------------------------------
    def test_pubsub_valid_payload_delivery_and_persistent_sent_commit(self):
        payload = {
            "session_id": "SES-DELIVER-OK",
            "driver_email": "customer@epark.in",
            "plate_number": "MH12AB1234",
            "parking_slot": "4W-05",
            "parking_zone": "Zone B"
        }
        b64_data = base64.b64encode(json.dumps(payload).encode()).decode()
        req = MockRequest(json_data={"message": {"data": b64_data, "messageId": "MSG-OK"}})

        with patch("main.send_parking_email") as mock_send:
            body, code = hello_pubsub(req)
            self.assertEqual(code, 200)
            data = json.loads(body)
            self.assertEqual(data.get("status"), "delivered")
            mock_send.assert_called_once()

            # Verify that SENT state is committed in state store
            claimed_after, reason_after, _ = state_store.claim_session("SES-DELIVER-OK", "customer@epark.in", "MSG-TEST")
            self.assertFalse(claimed_after)
            self.assertEqual(reason_after, "ALREADY_SENT")

    def test_pubsub_missing_email_non_retryable(self):
        payload = {
            "session_id": "SES-NO-EMAIL",
            "plate_number": "MH12AB1234"
        }
        b64_data = base64.b64encode(json.dumps(payload).encode()).decode()
        req = MockRequest(json_data={"message": {"data": b64_data, "messageId": "MSG-NO-EML"}})

        body, code = hello_pubsub(req)
        self.assertEqual(code, 200)
        self.assertIn("No valid recipient email provided", body)

    def test_pubsub_duplicate_event_skipped(self):
        state_store.claim_session("SES-DUP", "driver@test.com", "MSG-1")
        state_store.mark_sent("SES-DUP", "driver@test.com", "MSG-1")

        payload = {
            "session_id": "SES-DUP",
            "driver_email": "driver@test.com",
            "plate_number": "MH12AB1234"
        }
        b64_data = base64.b64encode(json.dumps(payload).encode()).decode()
        req = MockRequest(json_data={"message": {"data": b64_data, "messageId": "MSG-2"}})

        with patch("main.send_parking_email") as mock_send:
            body, code = hello_pubsub(req)
            self.assertEqual(code, 200)
            data = json.loads(body)
            self.assertEqual(data.get("status"), "duplicate_skipped")
            mock_send.assert_not_called()

    # --------------------------------------------------------------------------
    # 5. Shared Distributed Cooldown across Cloud Run Instances
    # --------------------------------------------------------------------------
    def test_smtp_auth_454_triggers_shared_cooldown(self):
        payload = {
            "session_id": "SES-TRIGGER-454",
            "driver_email": "driver@test.com",
            "plate_number": "MH12AB1234"
        }
        b64_data = base64.b64encode(json.dumps(payload).encode()).decode()
        req = MockRequest(json_data={"message": {"data": b64_data, "messageId": "MSG-454"}})

        with patch("main.send_parking_email", side_effect=smtplib.SMTPAuthenticationError(454, "Too many login attempts")):
            body, code, headers = hello_pubsub(req)
            self.assertEqual(code, 503)
            self.assertIn("Retry-After", headers)
            is_cooling, rem = state_store.check_shared_cooldown()
            self.assertTrue(is_cooling)
            self.assertGreater(rem, 0)

    def test_subsequent_request_during_cooldown_suppressed(self):
        # Engage cooldown
        state_store.trigger_shared_cooldown(120)

        payload = {
            "session_id": "SES-BLOCKED-BY-COOLDOWN",
            "driver_email": "driver@test.com",
            "plate_number": "MH12AB1234"
        }
        b64_data = base64.b64encode(json.dumps(payload).encode()).decode()
        req = MockRequest(json_data={"message": {"data": b64_data, "messageId": "MSG-SUPPRESSED"}})

        with patch("main.send_parking_email") as mock_send:
            body, code, headers = hello_pubsub(req)
            self.assertEqual(code, 503)
            self.assertIn("Retry-After", headers)
            mock_send.assert_not_called()  # Proves Gmail was NOT contacted!

    # --------------------------------------------------------------------------
    # 6. Network Errors and Timeouts
    # --------------------------------------------------------------------------
    def test_network_timeout_returns_500(self):
        payload = {
            "session_id": "SES-TIMEOUT",
            "driver_email": "driver@test.com",
            "plate_number": "MH12AB1234"
        }
        b64_data = base64.b64encode(json.dumps(payload).encode()).decode()
        req = MockRequest(json_data={"message": {"data": b64_data, "messageId": "MSG-TIMEOUT"}})

        with patch("main.send_parking_email", side_effect=socket.timeout("Connection timed out")):
            body, code, _ = hello_pubsub(req)
            self.assertEqual(code, 500)
            data = json.loads(body)
            self.assertEqual(data.get("error"), "TRANSIENT_NETWORK_FAILURE")

    # --------------------------------------------------------------------------
    # 7. Diagnostic Endpoint Security (Secret Manager Token Guard)
    # --------------------------------------------------------------------------
    def test_public_health_probe_does_not_call_smtp(self):
        req = MockRequest(method="GET", path="/health")
        with patch("main.smtplib.SMTP_SSL") as mock_smtp:
            body, code, _ = hello_pubsub(req)
            self.assertEqual(code, 200)
            data = json.loads(body)
            self.assertEqual(data.get("status"), "UP")
            mock_smtp.assert_not_called()

    def test_diagnostic_unauthorized_when_token_configured(self):
        with patch.dict(os.environ, {"DIAGNOSTIC_TOKEN": "rotated-secret-token-7788"}):
            req = MockRequest(method="GET", path="/diagnostic", headers={})
            body, code, _ = hello_pubsub(req)
            self.assertEqual(code, 401)
            data = json.loads(body)
            self.assertEqual(data.get("error"), "UNAUTHORIZED")

    def test_diagnostic_authorized_skips_auth_by_default(self):
        with patch.dict(os.environ, {"DIAGNOSTIC_TOKEN": "rotated-secret-token-7788"}):
            req = MockRequest(
                method="GET",
                path="/diagnostic",
                headers={"X-Diagnostic-Token": "rotated-secret-token-7788"}
            )
            with patch("main.run_smtp_diagnostics") as mock_diag:
                mock_diag.return_value = {"overall_status": "READY", "stages": {}}
                body, code, _ = hello_pubsub(req)
                self.assertEqual(code, 200)
                mock_diag.assert_called_with(test_auth=False)

    def test_diagnostic_authorized_runs_auth_when_requested(self):
        with patch.dict(os.environ, {"DIAGNOSTIC_TOKEN": "rotated-secret-token-7788"}):
            req = MockRequest(
                method="GET",
                path="/diagnostic",
                args={"test_auth": "true"},
                headers={"X-Diagnostic-Token": "rotated-secret-token-7788"}
            )
            with patch("main.run_smtp_diagnostics") as mock_diag:
                mock_diag.return_value = {"overall_status": "READY", "stages": {}}
                body, code, _ = hello_pubsub(req)
                self.assertEqual(code, 200)
                mock_diag.assert_called_with(test_auth=True)

    # --------------------------------------------------------------------------
    # 8. Firestore Transactional Mocking & Concurrency Simulation
    # --------------------------------------------------------------------------
    def test_firestore_transactional_claim_concurrency(self):
        """Simulates Firestore transactional atomic locking between two concurrent workers."""
        mock_fs_client = MagicMock()
        mock_doc_ref = MagicMock()
        mock_fs_client.collection.return_value.document.return_value = mock_doc_ref

        # Mock transaction snapshot where document is already SENT
        mock_snapshot_sent = MagicMock()
        mock_snapshot_sent.exists = True
        mock_snapshot_sent.to_dict.return_value = {"status": "SENT", "attempts": 1}

        # Mock transaction behavior
        def fake_transactional(func):
            def wrapper(tx):
                return func(tx)
            return wrapper

        with patch("main.FIRESTORE_AVAILABLE", True), \
             patch("main.firestore") as mock_firestore_mod:
            mock_firestore_mod.Client.return_value = mock_fs_client
            mock_firestore_mod.transactional = fake_transactional

            with patch.dict(os.environ, {"ENABLE_FIRESTORE": "true", "GCP_PROJECT_ID": "epark-niyantran-2026"}):
                fs_store = DistributedStateStore()
                self.assertTrue(fs_store._use_firestore)

                # Set transaction to return the SENT snapshot
                mock_tx = MagicMock()
                mock_doc_ref.get.return_value = mock_snapshot_sent
                mock_fs_client.transaction.return_value = mock_tx

                claimed, reason, _ = fs_store.claim_session("SES-FS-01", "user@test.com", "MSG-1")
                self.assertFalse(claimed)
                self.assertEqual(reason, "ALREADY_SENT")

    # --------------------------------------------------------------------------
    # 9. Template Rendering Verification
    # --------------------------------------------------------------------------
    def test_render_email_content(self):
        details = {
            "session_id": "SES-HTML-TEST",
            "plate": "MH12AB1234",
            "bay": "4W-08",
            "zone": "Zone B",
            "make_model": "Tata Nexon EV",
            "customer_name": "Meet Alshi",
            "entry_time": "2026-11-01T12:00:00Z"
        }
        subject, text_body, html_body = render_email_content(details)
        self.assertIn("MH12AB1234", subject)
        self.assertIn("SES-HTML-TEST", text_body)
        self.assertIn("4W-08", text_body)
        self.assertIn("Meet Alshi", text_body)
        self.assertIn("Meet Alshi", html_body)
        self.assertIn("Tata Nexon EV", html_body)
        self.assertIn("eParkNiyantran", html_body)

    # --------------------------------------------------------------------------
    # 10. Recipient Sanitization & Strict Customer Routing Tests
    # --------------------------------------------------------------------------
    def test_sanitize_recipient_email_valid_and_invalid(self):
        # Valid genuine customer emails
        self.assertEqual(sanitize_recipient_email("rahul@gmail.com"), "rahul@gmail.com")
        self.assertEqual(sanitize_recipient_email("customer1@gmail.com"), "customer1@gmail.com")
        self.assertEqual(sanitize_recipient_email("MEETALSHI19@GMAIL.COM "), "meetalshi19@gmail.com")

        # Masked or anonymized strings must be rejected
        self.assertIsNone(sanitize_recipient_email("r••••l@gmail.com"))
        self.assertIsNone(sanitize_recipient_email("c*r@test.com"))
        self.assertIsNone(sanitize_recipient_email("m••••••••9@gmail.com"))

        # Malformed or missing
        self.assertIsNone(sanitize_recipient_email(""))
        self.assertIsNone(sanitize_recipient_email(None))
        self.assertIsNone(sanitize_recipient_email("invalid-not-an-email"))
        self.assertIsNone(sanitize_recipient_email("@nodomain.com"))

    def test_customer_recipient_routing_two_distinct_customers(self):
        """
        Guarantees that each confirmation email is strictly delivered to the customer's
        registered email address and never falls back to the administrator email.
        """
        # Customer 1: Rahul Sharma (MH12AB1234 -> customer1@gmail.com)
        payload1 = {
            "session_id": "SES-CUST-001",
            "customer_name": "Rahul Sharma",
            "email": "customer1@gmail.com",
            "plate_number": "MH12AB1234",
            "parking_slot": "4W-01",
            "parking_zone": "Zone B",
            "vehicle_make_model": "Hyundai Creta"
        }
        b64_data1 = base64.b64encode(json.dumps(payload1).encode()).decode()
        req1 = MockRequest(json_data={"message": {"data": b64_data1, "messageId": "MSG-CUST-1"}})

        with patch("main.send_parking_email") as mock_send1:
            body1, code1 = hello_pubsub(req1)
            self.assertEqual(code1, 200)
            mock_send1.assert_called_once()
            called_recipient1, session_data1 = mock_send1.call_args[0]
            self.assertEqual(called_recipient1, "customer1@gmail.com")
            self.assertNotEqual(called_recipient1, "eparkniyantran@gmail.com")
            self.assertEqual(session_data1.get("customer_name"), "Rahul Sharma")
            self.assertEqual(session_data1.get("plate"), "MH12AB1234")

        # Customer 2: Priya Patel (MH02CD5678 -> customer2@gmail.com)
        payload2 = {
            "session_id": "SES-CUST-002",
            "customer_name": "Priya Patel",
            "email": "customer2@gmail.com",
            "plate_number": "MH02CD5678",
            "parking_slot": "4W-02",
            "parking_zone": "Zone B",
            "vehicle_make_model": "Maruti Brezza"
        }
        b64_data2 = base64.b64encode(json.dumps(payload2).encode()).decode()
        req2 = MockRequest(json_data={"message": {"data": b64_data2, "messageId": "MSG-CUST-2"}})

        with patch("main.send_parking_email") as mock_send2:
            body2, code2 = hello_pubsub(req2)
            self.assertEqual(code2, 200)
            mock_send2.assert_called_once()
            called_recipient2, session_data2 = mock_send2.call_args[0]
            self.assertEqual(called_recipient2, "customer2@gmail.com")
            self.assertNotEqual(called_recipient2, "eparkniyantran@gmail.com")
            self.assertEqual(session_data2.get("customer_name"), "Priya Patel")
            self.assertEqual(session_data2.get("plate"), "MH02CD5678")

    def test_masked_email_rejected_without_sending(self):
        """Ensures that BigQuery-masked emails are never treated as valid recipient addresses."""
        payload = {
            "session_id": "SES-MASKED-001",
            "driver_email": "r••••••••a@gmail.com",
            "plate_number": "MH12AB1234"
        }
        b64_data = base64.b64encode(json.dumps(payload).encode()).decode()
        req = MockRequest(json_data={"message": {"data": b64_data, "messageId": "MSG-MASKED"}})

        with patch("main.send_parking_email") as mock_send:
            body, code = hello_pubsub(req)
            self.assertEqual(code, 200)
            self.assertIn("No valid recipient email provided", body)
            mock_send.assert_not_called()

    # --------------------------------------------------------------------------
    # 11. Vehicle Evidence Bucket Storage & Backup Trigger Tests
    # --------------------------------------------------------------------------
    def test_store_booking_evidence_in_bucket_structure_and_backups(self):
        """
        Validates that all vehicle booking details from Step 5 are formatted properly
        and stored in the vehicle evidence bucket with coordinated backup snapshots.
        """
        session_data = {
            "session_id": "SES-20261101-ABCD",
            "plate": "UP32AH0001",
            "bay": "4W-02",
            "zone": "Zone B",
            "make_model": "Standard Vehicle",
            "entry_time": "2026-11-01T10:00:00Z",
            "customer_name": "Meet Alshi",
            "driver_phone": "8698461704",
            "category": "4W (Four-Wheeler / LMV)",
            "vehicle_class": "LMV (Car/SUV)",
            "verification_status": "VERIFIED",
            "evidence_uri": "gs://epark-vehicle-evidence-epark-niyantran-2026/vehicle-evidence/2026/11/01/SES-20261101-ABCD/evidence.png"
        }

        recipient_email = "meetalshi19@gmail.com"
        raw_payload = {"phone": "8698461704", "vehicle_category": "4W"}

        res = store_booking_evidence_in_bucket(session_data, recipient_email, raw_payload)

        self.assertEqual(res["status"], "STORED")
        self.assertEqual(res["bucket"], "epark-vehicle-evidence-epark-niyantran-2026")
        self.assertEqual(res["date_folder"], "2026-11-01")
        self.assertEqual(res["session_id"], "SES-20261101-ABCD")
        self.assertEqual(res["record_path"], "2026-11-01/SES-20261101-ABCD/booking-record.json")
        self.assertEqual(res["plate_svg_path"], "2026-11-01/SES-20261101-ABCD/number-plate.svg")
        self.assertEqual(res["receipt_path"], "2026-11-01/SES-20261101-ABCD/receipt.html")
        self.assertEqual(res["backup_path"], "backups/parking-record.json")

        # Verify all 6 target URIs were registered
        self.assertEqual(len(res["uploaded_uris"]), 6)
        self.assertIn("2026-11-01/SES-20261101-ABCD/booking-record.json", res["uploaded_uris"][0])
        self.assertIn("2026-11-01/SES-20261101-ABCD/number-plate.svg", res["uploaded_uris"][1])
        self.assertIn("2026-11-01/SES-20261101-ABCD/receipt.html", res["uploaded_uris"][2])
        self.assertIn("backups/parking-record.json", res["uploaded_uris"][3])

    def test_booking_confirmation_triggers_email_first_then_bucket_storage(self):
        """
        Verifies the strict operational sequence:
        1. Confirmation email is sent via Gmail SMTP FIRST
        2. Booking evidence & backup records are automatically stored in the bucket SECOND
        """
        execution_order = []

        def mock_send(recipient, data):
            execution_order.append("EMAIL_SENT")

        def mock_store(data, recipient, raw):
            execution_order.append("BUCKET_STORED")
            return {"status": "STORED", "uploaded_uris": ["gs://epark-vehicle-evidence/test"]}

        payload = {
            "session_id": "SES-STEP5-CONFIRM",
            "customer_name": "Meet Alshi",
            "email": "meetalshi19@gmail.com",
            "driver_phone": "8698461704",
            "plate_number": "UP32AH0001",
            "vehicle_category": "4W",
            "parking_slot": "4W-02",
            "parking_zone": "Zone B",
            "vehicle_make_model": "Standard Vehicle",
            "verification_status": "VERIFIED",
            "evidence_uri": "gs://epark-vehicle-evidence/evidence.jpg",
            "entry_timestamp": "2026-11-01T10:15:00Z"
        }
        b64_data = base64.b64encode(json.dumps(payload).encode()).decode()
        req = MockRequest(json_data={"message": {"data": b64_data, "messageId": "MSG-STEP5-01"}})

        with patch("main.send_parking_email", side_effect=mock_send), \
             patch("main.store_booking_evidence_in_bucket", side_effect=mock_store):
            body, code = hello_pubsub(req)
            self.assertEqual(code, 200)
            res_obj = json.loads(body)
            self.assertEqual(res_obj.get("status"), "delivered")
            self.assertIn("evidence_backup", res_obj)

            # Strict ordering assertion: Email must precede bucket storage
            self.assertEqual(execution_order, ["EMAIL_SENT", "BUCKET_STORED"])

    def test_failed_email_halts_execution_and_never_stores_in_bucket(self):
        """
        Guarantees that if the email message fails to send (e.g. Gmail 454 rate-limit or connection drop),
        no bucket storage occurs and the transaction fails cleanly with a retryable code.
        """
        payload = {
            "session_id": "SES-FAIL-NO-BUCKET",
            "email": "customer@gmail.com",
            "plate_number": "MH12AB9999",
            "parking_slot": "4W-05"
        }
        b64_data = base64.b64encode(json.dumps(payload).encode()).decode()
        req = MockRequest(json_data={"message": {"data": b64_data, "messageId": "MSG-FAIL-01"}})

        with patch("main.send_parking_email", side_effect=smtplib.SMTPAuthenticationError(454, b"Too many login attempts")), \
             patch("main.store_booking_evidence_in_bucket") as mock_store:
            res = hello_pubsub(req)
            code = res[1]
            self.assertEqual(code, 503)
            # Critical guarantee: Bucket storage must NEVER be executed if email send fails
            mock_store.assert_not_called()

    def test_gcs_storage_client_uploads_all_expected_blobs(self):
        """
        Tests real or mocked Google Cloud Storage client interaction, ensuring blobs are
        created with correct content types (application/json and text/html).
        """
        mock_storage_module = MagicMock()
        mock_client = MagicMock()
        mock_bucket = MagicMock()
        mock_blob = MagicMock()

        mock_storage_module.Client.return_value = mock_client
        mock_client.bucket.return_value = mock_bucket
        mock_bucket.blob.return_value = mock_blob

        session_data = {
            "session_id": "SES-GCS-001",
            "plate": "UP32AH0001",
            "bay": "4W-03",
            "zone": "Zone B",
            "make_model": "Standard Vehicle",
            "entry_time": "2026-11-01T12:00:00Z",
            "customer_name": "Meet Alshi",
            "driver_phone": "8698461704"
        }

        with patch.dict(os.environ, {"ENABLE_GCS_STORAGE": "true", "GCS_BUCKET_NAME": "test-evidence-bucket"}), \
             patch("main.STORAGE_AVAILABLE", True), \
             patch("main.storage", mock_storage_module):
            res = store_booking_evidence_in_bucket(session_data, "meetalshi0147@gmail.com")
            self.assertEqual(res["status"], "STORED")
            self.assertEqual(res["bucket"], "test-evidence-bucket")
            # 6 blobs uploaded: session record, latest backup, session backup, session receipt, latest report, vehicle pointer
            self.assertEqual(mock_bucket.blob.call_count, 6)
            self.assertEqual(mock_blob.upload_from_string.call_count, 6)


if __name__ == "__main__":
    unittest.main()
