from base64 import b64decode
from contextlib import closing
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from legal_fixtures import ConfirmedAudioClient, choices

from app.account import COOKIE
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

