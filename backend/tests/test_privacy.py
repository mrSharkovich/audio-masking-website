from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from threading import Event
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from app.account import COOKIE
from app.account_store import AccountStore, LEGAL_SCHEMA, SCHEMA
from app.config import Settings
from app.legal import AUDIO_PATHS, cleanup
from app.main import create_app
from app.masking import MaskingCancelled
from app.privacy_cleanup import remove_stale_workspaces
from legal_fixtures import LEGAL, REQUEST, account_audio_token, audio_choice, audio_headers, grant_account_audio, choices
from test_api import RecordingAdapter, wav


API = "/api/account/"
USER = {"name": "Demo", "email": "privacy@example.test", "password": "synthetic-password"}
ASR = AUDIO_PATHS["asr"]


class PrivacyTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory(dir=Path(__file__).resolve().parents[2] / "tmp")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.path = self.root / "accounts.sqlite3"
        self.adapter = RecordingAdapter()
        self.app = create_app(Settings(account_database=self.path, temp_directory=self.root, masking_stub=True),
                              {"gigaam-multi": self.adapter})
        self.client_number = 0
        self.client = self.new_client()

    def new_client(self):
        self.client_number += 1
        client = TestClient(self.app, headers=REQUEST, client=(f"127.0.0.{self.client_number}", 50000))
        self.addCleanup(client.close)
        return client

    def register(self, client, **fields):
        response = client.post(API + "register", json={
            **USER, **fields, **choices(client, consent="consent", terms="terms"),
        })
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()["id"]

    def transcribe(self, client, headers=None):
        return client.post(ASR, headers=headers or audio_headers(client, ASR),
                           data={"language": "ru"}, files={"file": ("sample.wav", wav())})

    def test_export_isolation_and_password_rotation(self):
        self.register(self.client)
        second = self.new_client()
        self.assertEqual(second.post(API + "login", json=USER).status_code, 200)
        other = self.new_client()
        self.register(other, email="other@example.test")
        self.assertEqual(other.post(API + "notes", json={"text": "Other note"}).status_code, 201)
        self.assertEqual(self.client.post(API + "notes", json={"text": "Own note"}).status_code, 201)
        self.assertEqual(self.new_client().get(API + "export").status_code, 401)
        export = self.client.get(API + "export")
        self.assertEqual(export.headers["cache-control"], "no-store")
        self.assertIn("attachment", export.headers["content-disposition"])
        self.assertEqual(export.json()["profile"]["email"], USER["email"])
        self.assertEqual([note["text"] for note in export.json()["notes"]], ["Own note"])
        for secret in ("Other note", "password_hash", "token_hash", self.client.cookies[COOKIE]):
            self.assertNotIn(secret, export.text)
        payload = {"current_password": "wrong", "new_password": "updated-password"}
        self.assertEqual(self.client.post(API + "password", json=payload).status_code, 403)
        self.assertEqual(second.get(API + "export").status_code, 200)
        payload["current_password"] = USER["password"]
        self.assertEqual(self.client.post(API + "password", json=payload).status_code, 204)
        self.assertEqual(self.client.get(API + "export").status_code, 200)
        self.assertEqual(second.get(API + "export").status_code, 401)
        self.assertEqual(other.get(API + "export").status_code, 200)
        self.assertEqual(second.post(API + "login", json=USER).status_code, 401)
        self.assertEqual(second.post(API + "login", json={**USER, "password": payload["new_password"]}).status_code, 200)

    def test_transcript_opt_in_retention_and_removal(self):
        self.register(self.client)
        self.assertFalse(self.client.get(API + "privacy").json()["save_transcripts"])
        self.assertEqual(self.transcribe(self.client).status_code, 200)
        self.assertEqual(self.client.get(API + "export").json()["experiments"], [])
        self.assertEqual(self.client.patch(API + "privacy/transcripts", json={"enabled": True}).status_code, 204)
        saved = self.transcribe(self.client).json()["text"]
        self.assertEqual(self.client.patch(API + "privacy/transcripts", json={"enabled": False}).status_code, 204)
        self.assertEqual(self.transcribe(self.client).json()["text"], saved)
        experiment, = self.client.get(API + "export").json()["experiments"]
        self.assertEqual(experiment["transcripts"][0]["text"], saved)
        self.assertEqual(self.client.delete(API + "privacy/transcripts").status_code, 204)
        self.assertEqual(self.client.get(API + "export").json()["experiments"][0]["transcripts"], [])

    def test_pending_asr_returns_text_after_preference_is_disabled(self):
        self.register(self.client)
        path = API + "privacy/transcripts"
        self.assertEqual(self.client.patch(path, json={"enabled": True}).status_code, 204)
        started, release = Event(), Event()

        def recognize(*_):
            started.set()
            if not release.wait(10):
                raise RuntimeError("Test did not release ASR")
            return "visible but not saved"

        headers = audio_headers(self.client, ASR)
        with patch.object(self.adapter, "transcribe", side_effect=recognize), ThreadPoolExecutor() as pool:
            result = pool.submit(self.transcribe, self.client, headers)
            try:
                self.assertTrue(started.wait(5))
                self.assertEqual(self.client.patch(path, json={"enabled": False}).status_code, 204)
            finally:
                release.set()
            self.assertEqual(result.result(timeout=5).json()["text"], "visible but not saved")
        self.assertEqual(self.client.get(API + "export").json()["experiments"], [])

    def test_transcript_deletion_blocks_pending_save_without_hiding_result(self):
        self.register(self.client)
        second = self.new_client()
        self.assertEqual(second.post(API + "login", json=USER).status_code, 200)
        path = API + "privacy/transcripts"
        self.assertEqual(second.patch(path, json={"enabled": True}).status_code, 204)
        self.assertEqual(self.transcribe(self.client).status_code, 200)
        started, release = Event(), Event()

        def recognize(*_):
            started.set()
            if not release.wait(10):
                raise RuntimeError("Test did not release ASR")
            return "visible after deletion"

        headers = audio_headers(self.client, ASR)
        with patch.object(self.adapter, "transcribe", side_effect=recognize), ThreadPoolExecutor() as pool:
            result = pool.submit(self.transcribe, self.client, headers)
            try:
                self.assertTrue(started.wait(5))
                self.assertEqual(second.delete(path).status_code, 204)
                self.assertTrue(second.get(API + "privacy").json()["save_transcripts"])
            finally:
                release.set()
            response = result.result(timeout=5)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()["text"], "visible after deletion")
        experiment, = second.get(API + "export").json()["experiments"]
        self.assertEqual(experiment["transcripts"], [])
        self.assertEqual(self.transcribe(self.client).status_code, 200)
        history = second.get(API + "export").json()["experiments"]
        self.assertEqual(sum(len(item["transcripts"]) for item in history), 1)

    def test_revocation_invalidates_approval_in_other_tabs_and_sessions(self):
        for signed_in in (False, True):
            with self.subTest(signed_in=signed_in):
                first, second = self.new_client(), self.new_client()
                if signed_in:
                    self.register(first)
                    self.assertEqual(second.post(API + "login", json=USER).status_code, 200)
                if signed_in:
                    self.assertEqual(grant_account_audio(first).status_code, 200)
                    issued = account_audio_token(first, "asr")
                else:
                    approval = audio_choice(first, "approval").json()["token"]
                    second.cookies.update(first.cookies)
                    issued = audio_choice(first, "asr", approval)
                self.assertEqual(issued.status_code, 201)
                self.assertEqual(second.delete(LEGAL + "audio").status_code, 204)
                for client in (first, second):
                    if signed_in:
                        self.assertEqual(client.get(LEGAL + "audio/consent").json()["status"], "withdrawn")
                        self.assertEqual(account_audio_token(client, "asr").status_code, 409)
                    else:
                        self.assertEqual(audio_choice(client, "asr", approval).status_code, 409)
                self.assertEqual(audio_choice(first, "asr").status_code, 409)
                if signed_in:
                    self.assertEqual(grant_account_audio(second).json()["status"], "active")
                self.assertEqual(self.transcribe(first, {
                    **REQUEST, "X-AudioMask-Audio-Confirmation": issued.json()["token"],
                }).status_code, 403)
                self.assertEqual(self.transcribe(first).status_code, 200)

    def test_selected_experiments_reflect_updates_and_exclude_deleted_or_foreign_rows(self):
        self.register(self.client)
        other = self.new_client()
        self.register(other, email="other@example.test")
        for client in (self.client, other):
            self.assertEqual(client.patch(API + "privacy/transcripts", json={"enabled": True}).status_code, 204)
            self.assertEqual(self.transcribe(client).status_code, 200)
        own, = self.client.get(API + "dashboard").json()["experiments"]
        foreign, = other.get(API + "dashboard").json()["experiments"]
        path = API + "experiments/selection"
        params = [("ids", own["id"]), ("ids", foreign["id"])]
        selected, = self.client.get(path, params=params).json()["experiments"]
        self.assertEqual(selected, own)
        self.assertEqual(self.client.delete(API + "privacy/transcripts").status_code, 204)
        selected, = self.client.get(path, params=params).json()["experiments"]
        self.assertEqual(selected["transcripts"], [])
        self.assertEqual(self.client.delete(API + "experiments/" + own["id"]).status_code, 204)
        self.assertEqual(self.client.get(path, params=params).json()["experiments"], [])

    def test_masking_revoked_in_another_session_stops_at_checkpoint(self):
        self.register(self.client)
        second = self.new_client()
        self.assertEqual(second.post(API + "login", json=USER).status_code, 200)
        started, cancelled = Event(), Event()

        def process(upload, mode, matrix, executor, settings, checkpoint):
            started.set()
            try:
                for _ in range(80):
                    checkpoint()
                    cancelled.wait(0.05)
                raise AssertionError("Masking should have been cancelled")
            except MaskingCancelled:
                cancelled.set()
                raise

        path = AUDIO_PATHS["masking"]
        headers = audio_headers(self.client, path)
        with patch("app.main.process_upload", side_effect=process), ThreadPoolExecutor() as pool:
            result = pool.submit(self.client.post, path, headers=headers, files={"file": ("sample.wav", wav())})
            self.assertTrue(started.wait(5))
            self.assertEqual(second.delete(LEGAL + "audio").status_code, 204)
            self.assertEqual(grant_account_audio(second).json()["status"], "active")
            response = result.result(timeout=8)
        self.assertTrue(cancelled.is_set())
        self.assertEqual(response.status_code, 403)
        self.assertEqual(self.client.get(API + "export").json()["experiments"], [])

    def test_withdrawal_and_new_explicit_consent(self):
        self.register(self.client)
        token = audio_headers(self.client, ASR)
        self.assertEqual(self.client.delete(LEGAL + "account").status_code, 204)
        self.assertEqual(self.client.get(API + "export").status_code, 200)
        self.assertEqual(self.client.post(API + "notes", json={"text": "Blocked"}).status_code, 409)
        self.assertEqual(self.client.patch(API + "profile", json={"name": "Blocked"}).status_code, 409)
        self.assertEqual(account_audio_token(self.client, "asr").status_code, 409)
        account_choice = choices(self.client, consent="consent")["consent"]
        self.assertEqual(self.client.post(LEGAL + "account/consent", json=account_choice).status_code, 204)
        self.assertEqual(self.transcribe(self.client, token).status_code, 403)
        self.assertEqual(self.transcribe(self.client).status_code, 200)
        consents = self.client.get(API + "privacy").json()["consents"]
        self.assertEqual([e["action"] for e in consents if e["purpose"] == "account"],
                         ["consented", "withdrawn", "consented"])

    def test_guest_revocation_and_cleanup_preserve_evidence(self):
        guest = self.new_client()
        other = self.new_client()
        token = audio_headers(guest, ASR)
        other_token = audio_headers(other, ASR)
        self.assertEqual(guest.delete(LEGAL + "audio", headers={"Sec-Fetch-Site": "cross-site"}).status_code, 403)
        self.assertEqual(guest.delete(LEGAL + "audio").status_code, 204)
        self.assertEqual(self.transcribe(guest, token).status_code, 403)
        self.assertEqual(self.transcribe(other, other_token).status_code, 200)
        self.assertEqual(self.transcribe(guest).status_code, 200)
        self.register(self.client)
        with AccountStore(self.path).connect() as db:
            before = db.execute("SELECT count(*) FROM consent_events").fetchone()[0]
            self.assertEqual(db.execute("SELECT count(*) FROM consent_events WHERE action='withdrawn'").fetchone()[0], 1)
            db.execute("UPDATE sessions SET expires = 0")
            db.execute("UPDATE audio_confirmations SET expires = 0")
            cleanup(db)
            self.assertEqual(db.execute("SELECT count(*) FROM sessions").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT count(*) FROM audio_confirmations").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT count(*) FROM consent_events").fetchone()[0], before)

    def test_account_delete_cascades_and_keeps_unlinked_evidence(self):
        user = self.register(self.client)
        other = self.new_client()
        other_id = self.register(other, email="other@example.test")
        second = self.new_client()
        self.assertEqual(second.post(API + "login", json=USER).status_code, 200)
        self.assertEqual(self.client.patch(API + "privacy/transcripts", json={"enabled": True}).status_code, 204)
        self.assertEqual(self.transcribe(self.client).status_code, 200)
        experiment, = self.client.get(API + "dashboard").json()["experiments"]
        self.assertEqual(self.client.post(API + "notes", json={
            "text": "Demo", "experiment_id": experiment["id"],
        }).status_code, 201)
        with AccountStore(self.path).connect() as db:
            db.execute("INSERT INTO quality_results VALUES (?, 'masked', ?)",
                       (experiment["id"], '{"PESQ":{"value":2.0}}'))
        path = API + "profile"
        payload = {"confirmed": False, "current_password": USER["password"]}
        self.assertEqual(self.client.request("DELETE", path, json=payload).status_code, 422)
        self.assertEqual(self.client.request("DELETE", path, json={"confirmed": True, "current_password": "wrong"}).status_code, 403)
        self.assertEqual(self.client.request("DELETE", path, json={**payload, "confirmed": True}).status_code, 204)
        self.assertEqual(second.get(API + "export").status_code, 401)
        self.assertEqual(other.get(API + "export").json()["profile"]["id"], other_id)
        with AccountStore(self.path).connect() as db:
            for table in ("experiments", "notes", "quality_results", "transcripts", "audio_confirmations", "transcript_preferences", "experiment_audio"):
                self.assertEqual(db.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 0, table)
            self.assertEqual(db.execute("SELECT count(*) FROM sessions").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT count(*) FROM account_deletions").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT count(*) FROM retained_consent_events").fetchone()[0], 4)
            self.assertFalse(db.execute("PRAGMA foreign_key_check").fetchall())

    def test_late_asr_cannot_write_after_revocation_deletion_logout_or_password_change(self):
        for action in ("audio", "account", "delete", "logout", "password"):
            with self.subTest(action=action):
                owner = self.new_client()
                credentials = {**USER, "email": f"{action}@example.test"}
                self.register(owner, **credentials)
                worker = self.new_client()
                self.assertEqual(worker.post(API + "login", json=credentials).status_code, 200)
                self.assertEqual(owner.patch(API + "privacy/transcripts", json={"enabled": True}).status_code, 204)
                started, release = Event(), Event()

                def blocked(*_):
                    started.set()
                    if not release.wait(10):
                        raise RuntimeError("Test did not release ASR")
                    return "late synthetic text"

                headers = audio_headers(worker, ASR)
                with patch.object(self.adapter, "transcribe", side_effect=blocked), ThreadPoolExecutor() as pool:
                    response = pool.submit(self.transcribe, worker, headers)
                    try:
                        self.assertTrue(started.wait(5))
                        if action == "delete":
                            result = owner.request("DELETE", API + "profile", json={
                                "confirmed": True, "current_password": USER["password"],
                            })
                            # The new account may reuse the SQLite rowid.
                            self.register(owner, **credentials)
                            self.assertEqual(owner.patch(API + "privacy/transcripts", json={"enabled": True}).status_code, 204)
                        elif action == "logout":
                            result = worker.post(API + "logout")
                        elif action == "password":
                            result = owner.post(API + "password", json={
                                "current_password": USER["password"], "new_password": "another-password",
                            })
                        else:
                            result = owner.delete(LEGAL + action)
                            if action == "account":
                                grant = choices(owner, consent="consent")["consent"]
                                self.assertEqual(owner.post(LEGAL + "account/consent", json=grant).status_code, 204)
                        self.assertEqual(result.status_code, 204, result.text)
                    finally:
                        release.set()
                    self.assertEqual(response.result(timeout=5).status_code, 403)
                self.assertEqual(owner.get(API + "export").json()["experiments"], [])


class PrivacyMigrationTests(unittest.TestCase):
    def test_v2_migration_preserves_data_and_previous_transcript_behavior(self):
        with TemporaryDirectory(dir=Path(__file__).resolve().parents[2] / "tmp") as directory:
            path = Path(directory) / "old.sqlite3"
            with closing(sqlite3.connect(path)) as db, db:
                db.executescript(SCHEMA + LEGAL_SCHEMA + "PRAGMA user_version=2;")
                db.execute("INSERT INTO users VALUES (1,'Demo','legacy@example.test','hash')")
                db.execute("INSERT INTO legal_documents VALUES ('consent',1,'archived','digest','2026-11-30')")
                db.execute("""INSERT INTO consent_events VALUES
                              ('e','account','consent',1,'digest',1,NULL,'consented','2026-11-30')""")
            store = AccountStore(path)
            for _ in range(2):
                with store.connect() as db:
                    self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 7)
                    self.assertTrue(store.saves_transcripts(db, 1))
                    self.assertEqual(db.execute("SELECT event_id FROM consent_events").fetchone()[0], "e")
                    self.assertFalse(db.execute("PRAGMA foreign_key_check").fetchall())

    def test_v2_migration_rolls_back_preferences_on_later_schema_failure(self):
        with TemporaryDirectory(dir=Path(__file__).resolve().parents[2] / "tmp") as directory:
            path = Path(directory) / "old.sqlite3"
            with closing(sqlite3.connect(path)) as db, db:
                db.executescript(SCHEMA + LEGAL_SCHEMA + "PRAGMA user_version=2;")
                db.execute("INSERT INTO users VALUES (1,'Demo','legacy@example.test','hash')")
                db.execute("CREATE TABLE account_deletions (unexpected TEXT)")
            with self.assertRaises(sqlite3.OperationalError):
                with AccountStore(path).connect():
                    self.fail("Conflicting schema was accepted")
            with closing(sqlite3.connect(path)) as db:
                self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 2)
                self.assertEqual(db.execute("SELECT id FROM users").fetchone()[0], 1)
                self.assertIsNone(db.execute(
                    "SELECT name FROM sqlite_master WHERE name='transcript_preferences'").fetchone())

    def test_offline_cleanup_removes_only_stale_workspaces(self):
        with TemporaryDirectory(dir=Path(__file__).resolve().parents[2] / "tmp") as directory:
            root = Path(directory).resolve()
            stale = root / "audiomask-quality-01234567"
            recent = root / "audiomask-mask-abcd1234"
            unrelated = root / "other-01234567"
            for entry in (stale, recent, unrelated):
                entry.mkdir()
            os.utime(stale, (1, 1))
            os.utime(unrelated, (1, 1))
            remove_stale_workspaces(root)
            self.assertEqual(set(root.iterdir()), {recent, unrelated})





