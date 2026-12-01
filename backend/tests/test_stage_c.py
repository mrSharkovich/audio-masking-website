from base64 import b64decode
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from hashlib import sha256
import os
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from threading import Event
import unittest
from unittest.mock import patch

from app.account import password_hash
from app.account_store import AccountStore, LEGAL_SCHEMA, PRIVACY_SCHEMA, SCHEMA
from app.config import Settings
from app.main import create_app
from legal_fixtures import ConfirmedAudioClient, REQUEST, choices
from test_api import RecordingAdapter, wav


API = "/api/account/"
USER = {"name": "Demo", "email": "stage-c@example.test", "password": "synthetic-password"}


class StageCTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory(dir=Path(__file__).resolve().parents[2] / "tmp")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.uploads = self.root / "audio"
        self.uploads.mkdir()
        self.path = self.root / "demo.sqlite3"
        self.store = AccountStore(self.path)
        self.app = create_app(Settings(account_database=self.path, temp_directory=self.uploads,
                                      masking_stub=True), {"gigaam-multi": RecordingAdapter()})
        self.client = self.new_client()
        self.owner = self.register(self.client)

    def new_client(self):
        client = ConfirmedAudioClient(self.app, client=("127.0.0.1", 50000), headers=REQUEST)
        self.addCleanup(client.close)
        return client

    def register(self, client, **fields):
        response = client.post(API + "register", json={
            **USER, **fields, **choices(client, consent="consent", terms="terms"),
        })
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()["id"]

    def mask(self, client=None):
        response = (client or self.client).post("/api/masking/process", files={"file": ("sample.wav", wav())})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def transcribe(self, audio, experiment=None, recording="original"):
        headers = {"X-AudioMask-Recording": recording}
        if experiment is not None:
            headers["X-AudioMask-Experiment"] = experiment
        return self.client.post("/api/asr/transcribe", headers=headers, data={"language": "ru"},
                                files={"file": ("sample.wav", audio)})

    def test_hashes_server_side_and_linked_results_reject_substituted_bytes(self):
        result = self.mask()
        identifier = result["experiment_id"]
        files = {"original": wav(), **{key: b64decode(result[key]["base64"]) for key in ("masked", "demasked")}}
        expected = {key: sha256(value).hexdigest() for key, value in files.items()}
        with self.store.connect() as db:
            self.assertEqual(dict(db.execute("SELECT recording,sha256 FROM experiment_audio")), expected)
        self.assertNotIn("_hashes", result)
        self.client.patch(API + "privacy/transcripts", json={"enabled": True})
        different = wav(frames=161)
        forged = self.transcribe(different, identifier)
        self.assertEqual(forged.status_code, 200)
        self.assertEqual(forged.headers["x-audiomask-history"], "error")
        self.assertEqual(self.transcribe(files["original"], identifier).status_code, 200)
        self.assertEqual(self.transcribe(files["demasked"], identifier, "demasked").status_code, 200)
        scores = {"comparisons": {"masked": {"PESQ": {"status": "success", "value": 2}}}}

        def assess(source, linked=True):
            metadata = {"X-AudioMask-Experiment": identifier, "X-AudioMask-SHA256": expected["original"]} if linked else {}
            return self.client.post("/api/quality/evaluate", headers=metadata, data={"pairs": "masked"},
                                    files={"original": ("source.wav", source), "masked": ("masked.wav", files["masked"])})

        with patch("app.quality.evaluate_uploads", return_value=scores):
            self.assertEqual(assess(different, linked=False).status_code, 200)
            wrong = assess(different)
            self.assertEqual(wrong.status_code, 200)
            self.assertEqual(wrong.headers["x-audiomask-history"], "error")
            experiment, = self.client.get(API + "dashboard").json()["experiments"]
            self.assertEqual(experiment["quality"], {})
            self.assertEqual(len(experiment["transcripts"]), 2)
            correct = assess(files["original"])
            self.assertNotIn("x-audiomask-history", correct.headers)
        self.assertEqual(self.client.get(API + "dashboard").json()["experiments"][0]["quality"], scores["comparisons"])

    def test_legacy_and_invalid_reference_then_standalone_and_guest(self):
        self.client.patch(API + "privacy/transcripts", json={"enabled": True})
        legacy = self.store.experiment(self.owner, "legacy.wav", 1, "completed")
        for identifier in (legacy, "invalid"):
            response = self.transcribe(wav(), identifier)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["x-audiomask-history"], "error")
        self.assertEqual(self.transcribe(wav()).status_code, 200)
        standalone = next(item for item in self.client.get(API + "dashboard").json()["experiments"]
                          if item["status"] == "transcription")
        guest = self.mask(self.new_client())
        self.assertNotIn("experiment_id", guest)
        with self.store.connect() as db:
            self.assertEqual([tuple(row) for row in db.execute("SELECT * FROM experiment_audio")],
                             [(standalone["id"], "original", sha256(wav()).hexdigest())])
        self.assertEqual(self.client.delete(API + "experiments/" + standalone["id"]).status_code, 204)
        with self.store.connect() as db:
            self.assertFalse(db.execute("SELECT 1 FROM experiment_audio").fetchall())

    def test_independent_dashboard_pages_bounded_and_full_export(self):
        other = self.new_client()
        alien = self.register(other, email="other@example.test")
        self.store.experiment(alien, "alien.wav", 0, "test")
        self.store.save_note(alien, "alien note", None)
        for index in range(23):
            experiment = self.store.experiment(self.owner, f"{index}.wav", 0, "test")
            self.store.save_note(self.owner, f"note {index}", experiment)
        first = self.client.get(API + "dashboard?summary=true").json()
        self.assertEqual(first["summary"], {"tests": 23, "processed": 0, "transcripts": 0, "assessments": 0})
        self.assertEqual(len(first["experiments"]), 20)
        self.assertEqual(len(first["notes"]), 20)
        self.assertEqual((first["next_offset"], first["next_notes_offset"]), (20, 20))
        second = self.client.get(API + "dashboard?offset=20&notes_offset=20&linked_notes=true").json()
        self.assertEqual(len(second["experiments"]), 3)
        self.assertEqual(len(second["notes"]), 3)
        self.assertEqual(len(second["linked_notes"]), 3)
        ids = {item["id"] for item in first["experiments"]}
        self.assertTrue(ids.isdisjoint(item["id"] for item in second["experiments"]))
        for query in ("limit=51", "offset=-1", "offset=99999999999999999999999"):
            self.assertEqual(self.client.get(API + "dashboard?" + query).status_code, 422)
        exported = self.client.get(API + "export")
        self.assertEqual(exported.status_code, 200)
        self.assertEqual(len(exported.json()["experiments"]), 23)
        self.assertEqual(len(exported.json()["notes"]), 23)
        self.assertNotIn("alien", exported.text)

    def test_same_site_sibling_rejected_before_password_or_audio(self):
        forged = {"Sec-Fetch-Site": "same-site"}
        self.assertEqual(self.client.post(API + "login", json=USER, headers=forged).status_code, 403)
        header = {**REQUEST, **forged}
        response = self.client.request("POST", "/api/asr/transcribe", headers=header)
        self.assertEqual(response.status_code, 403)
        self.assertEqual(response.json()["error"]["code"], "request_forbidden")

    def test_login_and_registration_share_attempt_limit(self):
        for _ in range(9):  # Registration consumed the first attempt for this address.
            self.assertEqual(self.client.post(API + "login", json={**USER, "password": "wrong"}).status_code, 401)
        self.assertEqual(self.client.post(API + "login", json=USER).status_code, 429)
        payload = {**USER, "email": "new@example.test", **choices(self.client, consent="consent", terms="terms")}
        self.assertEqual(self.client.post(API + "register", json=payload).status_code, 429)

    def test_login_validated_with_old_hash_cannot_create_session_after_password_change(self):
        second = self.new_client()
        checking, release = Event(), Event()

        def hash_password(value, salt):
            if not checking.is_set():
                checking.set()
                if not release.wait(8):
                    raise RuntimeError("Test did not release login")
            return password_hash(value, salt)

        with patch("app.account.password_hash", side_effect=hash_password), ThreadPoolExecutor() as pool:
            login = pool.submit(second.post, API + "login", json=USER)
            try:
                self.assertTrue(checking.wait(5))
                changed = self.client.post(API + "password", json={
                    "current_password": USER["password"], "new_password": "different-password",
                })
                self.assertEqual(changed.status_code, 204)
            finally:
                release.set()
            self.assertEqual(login.result(timeout=5).status_code, 401)
        self.assertEqual(second.get(API + "dashboard").status_code, 401)

    def test_v3_migration_preserves_legacy_rows_without_assigning_hashes(self):
        old = self.root / "v3.sqlite3"
        with closing(sqlite3.connect(old)) as db, db:
            db.executescript(SCHEMA + LEGAL_SCHEMA + PRIVACY_SCHEMA + "PRAGMA user_version=3;")
            db.execute("INSERT INTO users VALUES (1,'Demo','legacy@example.test','hash')")
            db.execute("INSERT INTO experiments VALUES ('legacy',1,'legacy.wav','wav',1,'2026-11-30','completed',NULL,NULL,NULL)")
        with AccountStore(old).connect() as db:
            self.assertEqual(db.execute("PRAGMA user_version").fetchone()[0], 4)
            self.assertEqual(db.execute("SELECT id FROM experiments").fetchone()[0], "legacy")
            self.assertFalse(db.execute("SELECT 1 FROM experiment_audio").fetchall())
            self.assertFalse(db.execute("PRAGMA foreign_key_check").fetchall())

    def test_storage_configuration_opt_in_and_fail_closed(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(Settings.from_env().account_database)
            with ConfirmedAudioClient(create_app(Settings.from_env())) as client:
                self.assertEqual(client.get("/api/health").status_code, 200)
                payload = {**choices(client, consent="audio-consent", materials="audio-policy"), "operation": "asr"}
                self.assertEqual(client.request("POST", API + "legal/audio", headers=REQUEST, json=payload).status_code, 503)
        settings = {"AUDIOMASK_ENV": "development", "AUDIOMASK_TEST_DATABASE": str(self.path),
                    "AUDIOMASK_TEMP_DIRECTORY": str(self.uploads)}
        with patch.dict(os.environ, settings, clear=True):
            self.assertEqual(Settings.from_env().account_database, self.path)
        with patch("app.config.REPOSITORY", self.root / "simulated-repository"):
            production = {"AUDIOMASK_ENV": "production",
                          "AUDIOMASK_ACCOUNT_DATABASE": str(self.root / "working.sqlite3"),
                          "AUDIOMASK_TEMP_DIRECTORY": str(self.uploads)}
            with patch.dict(os.environ, production, clear=True):
                configured = Settings.from_env()
                self.assertTrue(configured.account_secure_cookie)
                self.assertFalse(configured.account_database.exists())
            with patch.dict(os.environ, {**production, "AUDIOMASK_ACCOUNT_SECURE_COOKIE": "0"}, clear=True):
                with self.assertRaises(ValueError):
                    Settings.from_env()
        for changed in (
            {"AUDIOMASK_ACCOUNT_DATABASE": str(self.root / "working.sqlite3")},
            {"AUDIOMASK_TEST_DATABASE": "relative.sqlite3"},
            {"AUDIOMASK_TEST_DATABASE": str(self.uploads / "misplaced.sqlite3")},
            {"AUDIOMASK_TEMP_DIRECTORY": ""},
            {"AUDIOMASK_ENV": "production"},
            {"AUDIOMASK_ACCOUNT_SECURE_COOKIE": "true"},
        ):
            with self.subTest(changed=changed), patch.dict(os.environ, {**settings, **changed}, clear=True):
                with self.assertRaises(ValueError):
                    Settings.from_env()



