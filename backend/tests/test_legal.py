import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from hashlib import sha256
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from app.account import COOKIE
from app.account_store import AccountStore, SCHEMA
from app.config import Settings
from app.legal import AUDIO_PATHS, DOCUMENTS, GUEST_COOKIE, digest
from app.main import create_app
from legal_fixtures import LEGAL, REQUEST, account_audio_token, audio_choice, audio_headers, choices, grant_account_audio
from test_api import RecordingAdapter, wav


USER = {"name": "Demo", "email": "demo@example.test", "password": "synthetic-password"}


class LegalTests(unittest.TestCase):
    def setUp(self):
        root = Path(__file__).resolve().parents[2] / "tmp"
        temporary = TemporaryDirectory(dir=root)
        self.addCleanup(temporary.cleanup)
        self.path = Path(temporary.name) / "test.sqlite3"
        self.adapter = RecordingAdapter()
        self.app = create_app(Settings(account_database=self.path, temp_directory=Path(temporary.name),
                                       masking_stub=True), {"gigaam-multi": self.adapter})
        self.client = self.new_client()

    def new_client(self):
        client = TestClient(self.app, headers=REQUEST)
        self.addCleanup(client.close)
        return client

    def register(self, client=None, **overrides):
        client = client or self.client
        return client.post("/api/account/register", json={
            **USER, **choices(client, consent="consent", terms="terms"), **overrides,
        })

    def test_public_versions_and_atomic_separate_registration_events(self):
        catalog = self.client.get(LEGAL + "documents").json()
        self.assertEqual({item["document_id"] for item in catalog}, set(DOCUMENTS))
        for item in catalog:
            self.assertEqual(item["sha256"], sha256(item["text"].encode("utf-8")).hexdigest())
            expected_release = {
                "privacy": (4, "2026-12-02"), "audio-consent": (3, "2026-12-02"),
                "audio-policy": (2, "2026-12-02"), "consent": (2, "2026-11-30"), "terms": (1, "2026-11-30"),
            }[item["document_id"]]
            self.assertEqual((item["version"], item["published_at"]), expected_release)
        with AccountStore(self.path).connect():
            pass
        accepted = choices(self.client, consent="consent", terms="terms")
        for key in accepted:
            for invalid in (None, {"confirmed": False}, {"confirmed": "true"}, {"version": 999}, {"sha256": "0" * 64}):
                with self.subTest(key=key, invalid=invalid):
                    body = dict(accepted)
                    if invalid is None:
                        del body[key]
                    else:
                        body[key] = {**body[key], **invalid}
                    self.assertIn(self.client.post("/api/account/register", json={**USER, **body}).status_code,
                                  (409, 422))
        with patch("app.account.accept_account", side_effect=sqlite3.OperationalError("test failure")):
            self.assertEqual(self.register().status_code, 503)
        with closing(sqlite3.connect(self.path)) as db:
            for table in ("users", "sessions", "consent_events", "legal_documents"):
                self.assertEqual(db.execute(f"SELECT count(*) FROM {table}").fetchone()[0], 0)
        response = self.register()
        self.assertEqual(response.status_code, 201, response.text)
        with closing(sqlite3.connect(self.path)) as db, db:
            stored = db.execute("""
                SELECT purpose, action, user_id, guest_id, created_at FROM consent_events ORDER BY purpose
                """).fetchall()
            self.assertEqual([row[:4] for row in stored], [
                ("account", "consented", response.json()["id"], None),
                ("terms", "accepted", response.json()["id"], None),
            ])
            self.assertTrue(all(row[4].endswith("+00:00") for row in stored))
            self.assertEqual(db.execute("SELECT count(*) FROM legal_documents").fetchone()[0], 5)
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("UPDATE legal_documents SET text = 'changed' WHERE document_id = 'terms'")

    def test_existing_account_accepts_without_restricting_existing_data_management(self):
        # Simulate a migrated account by creating it through the original v1 contract.
        from app.account import password_hash
        with closing(sqlite3.connect(self.path)) as db, db:
            db.executescript(SCHEMA + "PRAGMA user_version = 1;")
            salt = bytes(16)
            db.execute("INSERT INTO users VALUES (1,?,?,?)", (
                USER["name"], USER["email"], salt.hex() + ":" + password_hash(USER["password"], salt),
            ))
        self.assertEqual(self.client.post("/api/account/login", json=USER).status_code, 200)
        self.assertEqual(self.client.get(LEGAL + "account").json(), {"missing": ["consent", "terms"]})
        self.assertEqual(self.client.get("/api/account/dashboard").status_code, 200)
        self.assertEqual(self.client.patch("/api/account/profile", json={"name": "Demo 2"}).status_code, 200)
        payload = {**choices(self.client, consent="audio-consent", materials="audio-policy"), "operation": "asr"}
        self.assertEqual(self.client.post(LEGAL + "audio", json=payload).status_code, 409)
        accepted = choices(self.client, consent="consent", terms="terms")
        self.assertEqual(self.new_client().post(LEGAL + "account", json=accepted).status_code, 401)
        for _ in range(2):
            self.assertEqual(self.client.post(LEGAL + "account", json=accepted).status_code, 204)
        self.assertEqual(self.client.get(LEGAL + "account").json(), {"missing": []})
        headers = audio_headers(self.client, AUDIO_PATHS["asr"])
        self.assertEqual(self.client.post("/api/account/logout").status_code, 204)
        self.assertEqual(self.client.post(AUDIO_PATHS["asr"], headers=headers).status_code, 403)
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM consent_events WHERE purpose IN ('account','terms')").fetchone()[0], 2)

    def test_rejects_before_receiving_body_for_each_audio_operation(self):
        for path in AUDIO_PATHS.values():
            with self.subTest(path=path):
                sent = []

                async def receive():
                    self.fail("Unconfirmed audio body was read")

                async def send(message):
                    sent.append(message)

                asyncio.run(self.app({"type": "http", "path": path, "method": "POST",
                                      "headers": [(b"x-audiomask-request", b"1")]}, receive, send))
                self.assertEqual(sent[0]["status"], 403)
                self.assertIn(b"audio_confirmation_required", sent[1]["body"])
        self.assertFalse(self.path.exists())

    def test_audio_requires_two_current_confirmations_and_rejects_cross_site(self):
        for operation, path in AUDIO_PATHS.items():
            with self.subTest(path=path):
                payload = {**choices(self.client, consent="audio-consent", materials="audio-policy"),
                           "operation": operation}
                for key in ("consent", "materials"):
                    for change in ({"confirmed": False}, {"sha256": "0" * 64}, {"version": 999}):
                        invalid = {**payload, key: {**payload[key], **change}}
                        self.assertEqual(self.client.post(LEGAL + "audio", json=invalid).status_code, 409)
                self.assertEqual(self.client.post(LEGAL + "audio", json=payload,
                                                  headers={"Sec-Fetch-Site": "cross-site"}).status_code, 403)
        self.assertFalse(self.path.exists())

    def test_one_time_expiry_context_and_operation_binding(self):
        path = AUDIO_PATHS["asr"]
        headers = audio_headers(self.client, path)
        intruder = self.new_client()
        audio_headers(intruder, path)
        self.assertEqual(intruder.post(path, headers=headers).status_code, 403)
        self.assertEqual(self.client.post(AUDIO_PATHS["masking"], headers=headers).status_code, 403)
        self.assertEqual(len(self.adapter.calls), 0)
        body = {"data": {"language": "ru"}, "files": {"file": ("fixture.wav", wav())}}
        self.assertEqual(self.client.post(path, headers=headers, **body).status_code, 200)
        self.assertEqual(self.client.post(path, headers=headers, **body).status_code, 403)
        expired = audio_headers(self.client, path)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("UPDATE audio_confirmations SET expires = 0 WHERE used = 0")
            tokens = [row[0] for row in db.execute("SELECT token_hash FROM audio_confirmations")]
            self.assertIn(digest(headers["X-AudioMask-Audio-Confirmation"]), tokens)
            guest_id = db.execute("""
                SELECT c.guest_id FROM consent_events c JOIN audio_confirmations a
                ON c.event_id = a.consent_event WHERE a.token_hash = ?
                """, (digest(headers["X-AudioMask-Audio-Confirmation"]),)).fetchone()[0]
            self.assertEqual(guest_id, digest(self.client.cookies[GUEST_COOKIE]))
        for path in AUDIO_PATHS.values():
            self.assertEqual(self.client.post(path, headers=expired, **body).status_code, 403)
        self.assertEqual(len(self.adapter.calls), 1)

    def test_guest_approval_status_checks_cookie_expiration_and_revocation(self):
        response = audio_choice(self.client, "approval")
        self.assertEqual(response.status_code, 201)
        approval = response.json()
        self.assertGreater(approval["expires"], 0)
        headers = {"X-AudioMask-Audio-Confirmation": approval["token"]}
        path = LEGAL + "audio/status"
        current = self.client.get(path, headers=headers)
        self.assertEqual(current.json(), {"active": True})
        self.assertEqual(current.headers["cache-control"], "no-store")
        other = self.new_client()
        self.assertEqual(other.get(path, headers=headers).json(), {"active": False})
        issued = audio_choice(self.client, "asr", approval["token"])
        self.assertEqual(issued.status_code, 201)
        self.assertEqual(self.client.get(path, headers={
            "X-AudioMask-Audio-Confirmation": issued.json()["token"],
        }).json(), {"active": False})
        with patch("app.legal.time", return_value=approval["expires"]):
            self.assertEqual(self.client.get(path, headers=headers).json(), {"active": False})
        other.cookies.set(GUEST_COOKIE, self.client.cookies[GUEST_COOKIE], path="/api")
        self.assertEqual(other.delete(LEGAL + "audio").status_code, 204)
        self.assertEqual(self.client.get(path, headers=headers).json(), {"active": False})
        self.assertEqual(audio_choice(self.client, "asr", approval["token"]).status_code, 409)

    def test_concurrent_replay_admits_only_one_upload(self):
        path = AUDIO_PATHS["asr"]
        headers = audio_headers(self.client, path)

        def submit(_):
            return self.client.post(path, headers=headers, data={"language": "ru"},
                                    files={"file": ("fixture.wav", wav())}).status_code

        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(sorted(pool.map(submit, range(2))), [200, 403])
        self.assertEqual(len(self.adapter.calls), 1)

    def test_old_audio_document_invalidates_unused_token(self):
        path = AUDIO_PATHS["asr"]
        previous = audio_headers(self.client, path)
        old = DOCUMENTS["audio-consent"]
        new_text = old["text"] + "\nНовая редакция."
        with patch.dict(DOCUMENTS, {"audio-consent": {**old, "version": old["version"] + 1, "text": new_text,
                                                      "sha256": digest(new_text)}}):
            self.assertEqual(self.client.post(path, headers=previous).status_code, 403)
            current = audio_headers(self.client, path)
            self.assertEqual(self.client.post(path, headers=current, data={"language": "ru"},
                                              files={"file": ("fixture.wav", wav())}).status_code, 200)
        with closing(sqlite3.connect(self.path)) as db:
            editions = db.execute("SELECT version, sha256 FROM legal_documents WHERE document_id = 'audio-consent' ORDER BY version").fetchall()
            self.assertEqual(editions, [(old["version"], old["sha256"]), (old["version"] + 1, digest(new_text))])

    def test_account_audio_consent_persists_across_files_and_sessions_without_importing_guest_choice(self):
        approval = audio_choice(self.client, "approval").json()["token"]
        guest_approval = {"X-AudioMask-Audio-Confirmation": approval}
        self.assertEqual(self.client.get(LEGAL + "audio/status", headers=guest_approval).json(), {"active": True})
        guest = audio_headers(self.client, AUDIO_PATHS["asr"])
        registration = self.register()
        self.assertEqual(registration.status_code, 201)
        user_id = registration.json()["id"]
        privacy = self.client.get("/api/account/privacy").json()
        self.assertEqual(privacy["missing"], [])
        self.assertEqual(privacy["account_consent"]["status"], "active")
        self.assertEqual(privacy["audio_consent"], {
            "status": "missing", "at": None, "expires": None, "history": [],
        })
        self.assertEqual(self.client.get(LEGAL + "audio/status", headers=guest_approval).json(), {"active": False})
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("""
                SELECT purpose, action, guest_id FROM consent_events WHERE user_id = ? ORDER BY purpose
            """, (user_id,)).fetchall(), [("account", "consented", None), ("terms", "accepted", None)])
            self.assertEqual(db.execute("SELECT COUNT(*) FROM account_audio_consents").fetchone()[0], 0)
            self.assertEqual(db.execute("""
                SELECT COUNT(*) FROM consent_events WHERE user_id IS NULL AND purpose = 'audio'
            """).fetchone()[0], 2)
        status_path = LEGAL + "audio/consent"
        status = self.client.get(status_path)
        self.assertEqual(status.json()["status"], "missing")
        self.assertEqual(status.headers["cache-control"], "no-store")
        self.assertEqual(account_audio_token(self.client, "asr").status_code, 409)
        self.assertEqual(audio_choice(self.client, "approval").status_code, 409)
        self.assertEqual(self.client.post(AUDIO_PATHS["asr"], headers=guest).status_code, 403)
        grant = grant_account_audio(self.client).json()
        self.assertEqual(grant["status"], "active")
        self.assertIsNotNone(grant["expires"])
        for filename in ("first.wav", "second.wav"):
            issued = account_audio_token(self.client, "asr")
            self.assertEqual(issued.status_code, 201)
            headers = {**REQUEST, "X-AudioMask-Audio-Confirmation": issued.json()["token"]}
            body = {"data": {"language": "ru"}, "files": {"file": (filename, wav())}}
            self.assertEqual(self.client.post(AUDIO_PATHS["asr"], headers=headers, **body).status_code, 200)
            self.assertEqual(self.client.post(AUDIO_PATHS["asr"], headers=headers, **body).status_code, 403)
        self.assertEqual(self.client.post("/api/account/logout").status_code, 204)
        self.assertEqual(account_audio_token(self.client, "asr").status_code, 401)
        self.assertEqual(self.client.post("/api/account/login", json=USER).status_code, 200)
        self.assertEqual(self.client.get(status_path).json(), grant)
        self.assertEqual(account_audio_token(self.client, "asr").status_code, 201)
        other = self.new_client()
        self.assertEqual(self.register(other, email="other@example.test").status_code, 201)
        self.assertEqual(other.get(status_path).json()["status"], "missing")
        self.assertEqual(account_audio_token(other, "asr").status_code, 409)

    def test_account_audio_requires_current_document_and_unexpired_consent(self):
        self.assertEqual(self.register().status_code, 201)
        self.assertEqual(grant_account_audio(self.client).status_code, 200)
        headers = audio_headers(self.client, AUDIO_PATHS["asr"])
        old = DOCUMENTS["audio-consent"]
        text = old["text"] + "\nНовая редакция."
        with patch.dict(DOCUMENTS, {"audio-consent": {**old, "version": old["version"] + 1,
                                                      "text": text, "sha256": digest(text)}}):
            self.assertEqual(self.client.get(LEGAL + "audio/consent").json()["status"], "outdated")
            self.assertEqual(account_audio_token(self.client, "asr").status_code, 409)
            self.assertEqual(self.client.post(AUDIO_PATHS["asr"], headers=headers).status_code, 403)
            self.assertEqual(grant_account_audio(self.client).json()["status"], "active")
            with AccountStore(self.path).connect() as db:
                db.execute("UPDATE account_audio_consents SET expires=0")
            self.assertEqual(self.client.get(LEGAL + "audio/consent").json()["status"], "expired")
            self.assertEqual(account_audio_token(self.client, "asr").status_code, 409)

    def test_authenticated_token_cannot_follow_new_session_or_account(self):
        self.assertEqual(self.register().status_code, 201)
        path = AUDIO_PATHS["asr"]
        original = audio_headers(self.client, path)
        other = self.new_client()
        self.assertEqual(self.register(other, email="other@example.test").status_code, 201)
        self.assertEqual(other.post(path, headers=original).status_code, 403)
        old_cookie = self.client.cookies[COOKIE]
        self.assertEqual(self.client.post("/api/account/login", json=USER).status_code, 200)
        self.assertNotEqual(self.client.cookies[COOKIE], old_cookie)
        self.assertEqual(self.client.post(path, headers=original).status_code, 403)


class MigrationTests(unittest.TestCase):
    def setUp(self):
        root = Path(__file__).resolve().parents[2] / "tmp"
        temporary = TemporaryDirectory(dir=root)
        self.addCleanup(temporary.cleanup)
        self.path = Path(temporary.name) / "migration.sqlite3"

    def create_v1(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.executescript(SCHEMA + "PRAGMA user_version = 1;")
            db.execute("INSERT INTO users VALUES (1,'demo','demo@example.test','test-hash')")
            db.execute("INSERT INTO sessions VALUES ('example-digest',1,1)")
            db.execute("INSERT INTO experiments VALUES ('e1',1,'sample.wav','wav',1,'utc','test',NULL,NULL,NULL)")
            db.execute("INSERT INTO quality_results VALUES ('e1','masked','{}')")
            db.execute("INSERT INTO transcripts VALUES ('e1','original','demo-model','ru','synthetic')")
            db.execute("INSERT INTO notes VALUES ('n1',1,'e1','demo note','utc','utc')")
            return self.snapshot(db)

    @staticmethod
    def snapshot(db):
        rows = {table: [tuple(row) for row in db.execute(f"SELECT * FROM {table}")]
                for table in ("sessions", "experiments", "quality_results", "transcripts", "notes")}
        rows["users"] = [tuple(row) for row in db.execute("SELECT id, name, email, password_hash FROM users")]
        return rows

    def test_filled_database_reopens_and_concurrent_migration_preserves_every_row(self):
        before = self.create_v1()

        def reopen():
            with AccountStore(self.path).connect() as db:
                self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 7)
                self.assertEqual(db.execute("PRAGMA foreign_keys").fetchone()[0], 1)
                self.assertFalse(db.execute("PRAGMA foreign_key_check").fetchall())
                self.assertEqual(self.snapshot(db), before)
                self.assertEqual(db.execute("SELECT transcript_generation FROM users").fetchone()[0], 0)
                self.assertEqual(db.execute("SELECT count(*) FROM consent_events").fetchone()[0], 0)

        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(lambda _: reopen(), range(4)))
        reopen()

    def test_unknown_newer_version_and_failed_migration_leave_original_unchanged(self):
        self.create_v1()
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("DELETE FROM users WHERE id = 1")  # populate dangling v1 references
        with self.assertRaises(sqlite3.IntegrityError), AccountStore(self.path).connect():
            self.fail("Corrupt v1 accepted")
        with closing(sqlite3.connect(self.path)) as db, db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 1)
            self.assertIsNone(db.execute("SELECT name FROM sqlite_master WHERE name = 'legal_documents'").fetchone())
            db.execute("PRAGMA user_version = 42")
        with self.assertRaises(sqlite3.DatabaseError), AccountStore(self.path).connect():
            self.fail("Unknown schema accepted")
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 42)
            self.assertEqual(db.execute("SELECT count(*) FROM experiments").fetchone()[0], 1)




