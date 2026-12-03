from base64 import b64decode
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from threading import Barrier
import unittest
from unittest.mock import patch

from legal_fixtures import ConfirmedAudioClient, choices

from app.account import COOKIE, password_hash
from app.account_store import (
    AccountStore, INTEGRITY_SCHEMA, LEGAL_SCHEMA, PRIVACY_SCHEMA, SCHEMA, TRANSCRIPT_GENERATION_SCHEMA,
)
from app.config import Settings
from app.main import create_app
from test_api import RecordingAdapter, wav


API = "/api/account/"
HEADERS = {"X-AudioMask-Request": "1"}
CREDENTIALS = {"name": "Исследователь", "email": "researcher@example.test", "password": "synthetic-password"}


class AccountTests(unittest.TestCase):
    def setUp(self):
        scratch = Path(__file__).resolve().parents[2] / "tmp"
        scratch.mkdir(exist_ok=True)
        temporary = TemporaryDirectory(dir=scratch)
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.uploads = root / "uploads"
        self.uploads.mkdir()
        self.database = root / "accounts.sqlite3"
        self.settings = Settings(account_database=self.database, account_secure_cookie=True,
                                 temp_directory=self.uploads, masking_stub=True)
        self.client = self.new_client()

    def new_client(self):
        adapters = {"gigaam-multi": RecordingAdapter(), "whisper": RecordingAdapter()}
        client = ConfirmedAudioClient(create_app(self.settings, adapters), base_url="https://localhost",
                            client=("127.0.0.1", 50000), headers=HEADERS)
        self.addCleanup(client.close)
        return client

    def register(self, client=None, **overrides):
        client = client or self.client
        confirmations = choices(client, consent="consent", terms="terms")
        response = client.post(API + "register", json={**CREDENTIALS, **overrides, **confirmations})
        self.assertEqual(response.status_code, 201, response.text)
        return response

    def dashboard(self, client=None):
        response = (client or self.client).get(API + "dashboard")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def mask(self, client=None, audio=None):
        return (client or self.client).post("/api/masking/process",
                                          files={"file": ("sample.wav", wav() if audio is None else audio)},
                                          data={"mode": "one-sided", "matrix": "512"})

    def test_registration_login_session_logout_and_validation(self):
        self.assertIsNone(self.client.get(API + "session").json())
        self.assertEqual(self.client.get(API + "dashboard").status_code, 401)
        self.assertEqual(self.client.post(API + "register", json=CREDENTIALS,
                                          headers={"X-AudioMask-Request": ""}).status_code, 403)
        invalid = self.client.post(API + "register", json={**CREDENTIALS, "password": "short-value"})
        self.assertEqual(invalid.status_code, 422)
        self.assertNotIn("short-value", invalid.text)
        registration = self.register(email="Researcher@EXAMPLE.TEST")
        secure_cookie = registration.headers["set-cookie"].lower()
        for attribute in ("httponly", "secure", "samesite=strict", "path=/api"):
            self.assertIn(attribute, secure_cookie)
        self.assertEqual(registration.headers["cache-control"], "no-store")
        self.assertEqual(self.client.get(API + "session").json()["email"], CREDENTIALS["email"])
        confirmations = choices(self.client, consent="consent", terms="terms")
        self.assertEqual(self.client.post(API + "register", json={**CREDENTIALS, **confirmations}).status_code, 409)
        token = self.client.cookies.get(COOKIE)
        with closing(sqlite3.connect(self.database)) as db, db:
            self.assertNotIn(CREDENTIALS["password"], db.execute("SELECT password_hash FROM users").fetchone()[0])
            self.assertNotEqual(token, db.execute("SELECT token_hash FROM sessions").fetchone()[0])
        self.assertEqual(self.client.patch(API + "profile", json={"name": "Новое имя"}).json()["name"], "Новое имя")
        self.assertEqual(self.client.post(API + "logout").status_code, 204)
        self.client.cookies.set(COOKIE, token)
        self.assertEqual(self.client.get(API + "dashboard").status_code, 401)
        self.client.cookies.clear()
        self.assertEqual(self.client.post(API + "login", json={**CREDENTIALS, "password": "bad"}).status_code, 401)
        self.assertEqual(self.client.post(API + "login", json=CREDENTIALS).json()["name"], "Новое имя")
        with closing(sqlite3.connect(self.database)) as db, db:
            db.execute("UPDATE sessions SET expires = 0")
        self.assertEqual(self.client.get(API + "dashboard").status_code, 401)

    def test_duplicate_email_variants_return_conflict(self):
        registered = self.register(email="  Researcher@EXAMPLE.TEST\t")
        self.assertEqual(registered.json()["email"], CREDENTIALS["email"])
        confirmations = choices(self.client, consent="consent", terms="terms")
        for email in (CREDENTIALS["email"], "RESEARCHER@example.test", "\t researcher@example.test "):
            with self.subTest(email=email):
                response = self.client.post(API + "register", json={**CREDENTIALS, **confirmations, "email": email})
                self.assertEqual(response.status_code, 409)
                self.assertEqual(response.json(), {"detail": "Эта электронная почта уже используется."})
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("SELECT email FROM users").fetchall(), [(CREDENTIALS["email"],)])
            self.assertEqual(db.execute("SELECT count(*) FROM sessions").fetchone()[0], 1)

    def test_concurrent_registration_creates_one_account(self):
        clients = [self.client, self.new_client()]
        emails = ["  RESEARCHER@example.test ", CREDENTIALS["email"]]
        confirmations = choices(self.client, consent="consent", terms="terms")
        barrier = Barrier(2)

        def register(index):
            barrier.wait(timeout=5)
            return clients[index].post(API + "register", json={**CREDENTIALS, **confirmations, "email": emails[index]})

        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(register, range(2)))
        self.assertEqual(sorted(response.status_code for response in responses), [201, 409])
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("SELECT email FROM users").fetchall(), [(CREDENTIALS["email"],)])
            self.assertEqual(db.execute("SELECT count(*) FROM sessions").fetchone()[0], 1)
            self.assertEqual(db.execute("SELECT count(*) FROM consent_events").fetchone()[0], 2)

    def create_v5_accounts(self, emails):
        salt = bytes(16)
        stored_hash = salt.hex() + ":" + password_hash(CREDENTIALS["password"], salt)
        with closing(sqlite3.connect(self.database)) as db, db:
            db.executescript(SCHEMA + LEGAL_SCHEMA + PRIVACY_SCHEMA + INTEGRITY_SCHEMA
                             + TRANSCRIPT_GENERATION_SCHEMA + "PRAGMA user_version=5;")
            db.executemany("INSERT INTO users(name,email,password_hash) VALUES (?,?,?)",
                           [(CREDENTIALS["name"], email, stored_hash) for email in emails])

    def test_v5_migration_preserves_email_and_enforces_normalized_uniqueness(self):
        legacy_email = "\t Researcher@EXAMPLE.TEST "
        self.create_v5_accounts([legacy_email, "other@example.test"])
        with AccountStore(self.database).connect() as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 7)
            self.assertEqual(db.execute("SELECT email FROM users WHERE id=1").fetchone()[0], legacy_email)
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("INSERT INTO users(name,email,password_hash) VALUES ('Demo',?,'hash')",
                           (CREDENTIALS["email"],))
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("UPDATE users SET email=? WHERE id=2", (CREDENTIALS["email"],))
            self.assertEqual(db.execute("SELECT email FROM users WHERE id=2").fetchone()[0], "other@example.test")
        login = self.client.post(API + "login", json=CREDENTIALS)
        self.assertEqual(login.status_code, 200, login.text)
        self.assertEqual(login.json()["email"], legacy_email)

    def test_v5_migration_rolls_back_for_normalized_duplicates(self):
        emails = [" áccount@example.test ", "\tÁCCOUNT@EXAMPLE.TEST"]
        self.create_v5_accounts(emails)
        with self.assertRaisesRegex(sqlite3.DatabaseError, "duplicate normalized emails"):
            with AccountStore(self.database).connect():
                self.fail("Conflicting database was opened")
        response = self.client.post(API + "login", json=CREDENTIALS)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["error"]["code"], "storage_unavailable")
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 5)
            self.assertEqual(db.execute("SELECT id,email FROM users ORDER BY id").fetchall(), list(enumerate(emails, 1)))
            self.assertIsNone(db.execute("SELECT 1 FROM sqlite_master WHERE name='users_normalized_email'").fetchone())

    def test_guest_processing_and_failed_attempt(self):
        guest = self.mask()
        self.assertEqual(guest.status_code, 200, guest.text)
        self.assertNotIn("experiment_id", guest.json())
        with closing(sqlite3.connect(self.database)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM users").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT count(*) FROM experiments").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT count(*) FROM consent_events WHERE guest_id IS NOT NULL").fetchone()[0], 2)
        self.register()
        self.assertEqual(self.dashboard()["experiments"], [])
        self.assertEqual(self.mask(audio=b"invalid").status_code, 503)
        experiment, = self.dashboard()["experiments"]
        self.assertEqual(experiment["status"], "failed")
        self.assertIsNone(experiment["duration"])
        self.assertIsNone(experiment["applied_matrix"])
        self.assertEqual(list(self.uploads.iterdir()), [])

    def test_persistent_history_three_pairs_transcripts_and_isolation(self):
        self.register()
        self.assertEqual(self.client.patch(API + "privacy/transcripts", json={"enabled": True}).status_code, 204)
        response = self.mask()
        self.assertEqual(response.status_code, 200, response.text)
        mask = response.json()
        identifier = mask["experiment_id"]
        linked = {"X-AudioMask-Experiment": identifier}
        other = self.new_client()
        self.register(other, email="other@example.test")
        self.assertEqual(self.dashboard(other), {"experiments": [], "notes": []})

        pairs = {
            pair: {"PESQ": {"status": "success", "value": value}, "ViSQOL": {"status": "unavailable", "message": "Недоступно"}}
            for pair, value in (("masked", 2.0), ("demasked", 3.0), ("masked_demasked", 4.0))
        }
        files = {"original": ("sample.wav", wav())}
        files.update({key: (key + ".wav", b64decode(mask[key]["base64"])) for key in ("masked", "demasked")})
        with patch("app.quality.evaluate_uploads", return_value={"comparisons": pairs}):
            for client in (other, self.client):
                quality = client.post("/api/quality/evaluate", data={"pairs": list(pairs)}, files=files, headers=linked)
                self.assertEqual(quality.status_code, 200, quality.text)
                if client is other:
                    self.assertEqual(self.dashboard()["experiments"][0]["quality"], {})
        for language, recording in (("ru", "original"), ("en", "demasked")):
            response = self.client.post("/api/asr/transcribe", data={"language": language},
                                        files={"file": files[recording]}, headers={**linked, "X-AudioMask-Recording": recording})
            self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(other.delete(API + "experiments/" + identifier).status_code, 404)
        response = other.post("/api/asr/transcribe", data={"language": "en"},
                              files={"file": files["original"]}, headers=linked)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.dashboard(other)["experiments"], [])
        restarted = self.new_client()
        restarted.cookies.set(COOKIE, self.client.cookies.get(COOKIE))
        experiment, = self.dashboard(restarted)["experiments"]
        self.assertEqual(experiment["quality"], pairs)
        self.assertEqual({item["model"] for item in experiment["transcripts"]}, {"gigaam-multi", "whisper"})
        self.assertEqual((experiment["status"], experiment["filename"], experiment["format"]), ("test", "sample.wav", "wav"))
        self.assertEqual((experiment["mode"], experiment["selected_matrix"], experiment["applied_matrix"]), ("one-sided", 512, 16))
        self.assertEqual(experiment["duration"], 0.01)
        self.assertNotIn("masked", experiment)
        self.assertEqual(list(self.uploads.iterdir()), [])

    def test_standalone_transcript_and_note_crud(self):
        self.register()
        self.assertEqual(self.client.patch(API + "privacy/transcripts", json={"enabled": True}).status_code, 204)
        response = self.client.post("/api/asr/transcribe", data={"language": "ru"},
                                    files={"file": ("source.wav", wav())})
        self.assertEqual(response.status_code, 200)
        experiment, = self.dashboard()["experiments"]
        self.assertEqual(experiment["status"], "transcription")
        self.assertEqual(experiment["transcripts"][0]["recording"], "original")
        orig = self.client.post(API + "notes", json={"text": "Самостоятельная"})
        self.assertEqual(orig.status_code, 201, orig.text)
        note_path = API + "notes/" + orig.json()["id"]
        edited = self.client.patch(note_path, json={"text": "Наблюдение", "experiment_id": experiment["id"]})
        self.assertEqual(edited.status_code, 200, edited.text)
        note, = self.dashboard()["notes"]
        self.assertEqual(note["experiment_id"], experiment["id"])
        self.assertGreaterEqual(note["updated_at"], note["created_at"])
        other = self.new_client()
        self.register(other, email="other@example.test")
        self.assertEqual(other.post(API + "notes", json={"text": "Чужая", "experiment_id": experiment["id"]}).status_code, 404)
        self.assertEqual(other.patch(note_path, json={"text": "Чужая"}).status_code, 404)
        self.assertEqual(other.delete(note_path).status_code, 404)
        self.assertEqual(self.client.delete(API + "experiments/" + experiment["id"]).status_code, 204)
        note, = self.dashboard()["notes"]
        self.assertEqual(note["text"], "Наблюдение")
        self.assertIsNone(note["experiment_id"])
        self.assertEqual(self.client.delete(note_path).status_code, 204)
        self.assertEqual(self.dashboard(), {"experiments": [], "notes": []})

