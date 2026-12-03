from contextlib import contextmanager, closing
import sqlite3
from time import time
import unittest

from fastapi import HTTPException, Request, Response

from app.account import Accounts, COOKIE, Registration
from app.account_store import migrate
from app.legal import (
    AUDIO_PATHS, DOCUMENTS, GUEST_COOKIE, AccountAudioChoice, AudioChoices, AudioOperation, account_audio_status,
    accept_account, digest, event, grant_account_audio, publish,
)


class AudioConsentStorageTests(unittest.TestCase):
    def setUp(self):
        self.db = self.enterContext(closing(sqlite3.connect(":memory:")))
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys=ON")
        migrate(self.db)
        self.accounts = Accounts(None, False)
        self.accounts.store.connect = self.connect
        self.cookies = "a" * 43, "b" * 43
        with self.db:
            publish(self.db)
            self.db.execute("INSERT INTO users (id,name,email,password_hash) VALUES (1,'Demo','demo@example.test','hash')")
            accept_account(self.db, 1)
            self.db.executemany("INSERT INTO sessions VALUES (?,1,?)",
                                [(digest(cookie), int(time()) + 3600) for cookie in self.cookies])

    @contextmanager
    def connect(self):
        with self.db:
            yield self.db

    def request(self, session=0, token=None):
        headers = [(b"cookie", f"{COOKIE}={self.cookies[session]}".encode())]
        if token:
            headers.append((b"x-audiomask-audio-confirmation", token.encode()))
        return Request({"type": "http", "path": AUDIO_PATHS["asr"], "headers": headers})

    def grant(self):
        choices = {name: {"confirmed": True, **DOCUMENTS[key]}
                   for name, key in (("consent", "audio-consent"), ("materials", "audio-policy"))}
        with self.db:
            return grant_account_audio(self.db, 1, AccountAudioChoice(**choices))

    def issue(self, session=0):
        return self.accounts.legal.issue_account(AudioOperation(operation="asr"), self.request(session))["token"]

    def test_used_token_stays_invalid_after_cross_session_regrant(self):
        with self.assertRaises(HTTPException) as missing:
            self.issue()
        self.assertEqual(missing.exception.status_code, 409)
        initial = self.grant()
        self.assertEqual(initial["status"], "active")
        old = self.issue()
        old_request = self.request(token=old)
        self.assertEqual(self.accounts.legal.consume(self.request(1, old)), (False, 1))
        self.assertEqual(self.accounts.legal.consume(old_request), (True, 1))
        old_request.state.audio_user = 1
        self.assertTrue(self.accounts.legal.active(old_request))
        self.assertEqual(self.accounts.legal.consume(old_request), (False, 1))
        with self.db:
            self.accounts.legal.withdraw_audio(self.db, self.request(1))
        self.assertEqual(account_audio_status(self.db, 1)["status"], "withdrawn")
        with self.assertRaises(HTTPException) as withdrawn:
            self.issue()
        self.assertEqual(withdrawn.exception.status_code, 409)
        renewed = self.grant()
        self.assertEqual(renewed["status"], "active")
        self.assertNotEqual(renewed["grant_id"], initial["grant_id"])
        self.assertFalse(self.accounts.legal.active(old_request))
        self.assertFalse(self.accounts.record_if_allowed(old_request, lambda db: self.fail("Saved stale result"), ()))
        self.assertEqual(self.accounts.legal.consume(self.request(token=self.issue())), (True, 1))
        history = account_audio_status(self.db, 1, history=True)["history"]
        self.assertEqual([item["action"] for item in history], ["consented", "withdrawn", "consented"])
        self.assertEqual(len({item["event_id"] for item in history}), 3)

    def test_guest_expiry_and_isolation_from_account(self):
        def guest(cookie=None, token=None):
            headers = [] if cookie is None else [(b"cookie", cookie)]
            if token:
                headers.append((b"x-audiomask-audio-confirmation", token.encode()))
            return Request({"type": "http", "path": AUDIO_PATHS["asr"], "headers": headers})

        choices = {name: {"confirmed": True, **DOCUMENTS[key]}
                   for name, key in (("consent", "audio-consent"), ("materials", "audio-policy"))}
        response = Response()
        approval = self.accounts.legal.issue(AudioChoices(operation="approval", **choices), guest(), response)["token"]
        cookie = response.headers["set-cookie"].split(";", 1)[0].encode()
        self.assertTrue(cookie.startswith(GUEST_COOKIE.encode() + b"="))
        self.assertEqual(self.accounts.legal.guest_approval_status(guest(cookie, approval)), {"active": True})
        self.assertEqual(self.accounts.legal.guest_approval_status(guest(token=approval)), {"active": False})
        proof = AudioChoices(operation="asr", approval=approval, **choices)
        token = self.accounts.legal.issue(proof, guest(cookie), Response())["token"]
        expires = self.db.execute("SELECT expires FROM audio_confirmations WHERE token_hash IN (?,?)",
                                  (digest(approval), digest(token))).fetchall()
        self.assertEqual(len(expires), 2)
        self.assertEqual(expires[0][0], expires[1][0])
        self.assertEqual(account_audio_status(self.db, 1)["status"], "missing")
        self.assertEqual(self.accounts.legal.consume(self.request(token=token)), (False, None))
        self.assertEqual(self.accounts.legal.consume(guest(cookie, token)), (True, None))
        self.assertEqual(self.accounts.legal.consume(guest(cookie, token)), (False, None))
        with self.db:
            self.accounts.legal.withdraw_audio(self.db, guest(cookie))
        self.assertEqual(self.accounts.legal.guest_approval_status(guest(cookie, approval)), {"active": False})
        with self.assertRaises(HTTPException) as withdrawn:
            self.accounts.legal.issue(proof, guest(cookie), Response())
        self.assertEqual(withdrawn.exception.status_code, 409)

    def test_registration_with_guest_cookie_keeps_account_permissions_separate(self):
        def endpoint(path, method):
            return next(route.endpoint for route in self.accounts.router.routes
                        if route.path == "/api/account/" + path and method in route.methods)

        def request(*cookies, token=None):
            headers = [] if not cookies else [(b"cookie", "; ".join(cookies).encode())]
            if token:
                headers.append((b"x-audiomask-audio-confirmation", token.encode()))
            return Request({"type": "http", "path": "/api/account", "headers": headers})

        guest_response = Response()
        guest_choices = {name: {"confirmed": True, **DOCUMENTS[key]}
                         for name, key in (("consent", "audio-consent"), ("materials", "audio-policy"))}
        approval = endpoint("legal/audio", "POST")(
            AudioChoices(operation="approval", **guest_choices), request(), guest_response,
        )
        self.assertGreater(approval["expires"], int(time()))
        guest_cookie = guest_response.headers["set-cookie"].split(";", 1)[0]
        self.assertEqual(endpoint("legal/audio/status", "GET")(
            request(guest_cookie, token=approval["token"]), Response(),
        ), {"active": True})

        registration = Registration(
            name="Synthetic", email="new@example.test", password="synthetic-password",
            consent={"confirmed": True, **DOCUMENTS["consent"]},
            terms={"confirmed": True, **DOCUMENTS["terms"]},
        )
        account_response = Response()
        user = endpoint("register", "POST")(registration, request(guest_cookie), account_response)
        account_cookie = account_response.headers["set-cookie"].split(";", 1)[0]
        signed_in = request(guest_cookie, account_cookie, token=approval["token"])
        self.assertEqual(endpoint("legal/audio/status", "GET")(signed_in, Response()), {"active": False})
        privacy = endpoint("privacy", "GET")(signed_in, offset=0)
        self.assertEqual(privacy["missing"], [])
        self.assertEqual(privacy["account_consent"]["status"], "active")
        self.assertEqual(privacy["audio_consent"], {
            "status": "missing", "at": None, "expires": None, "history": [],
        })
        rows = self.db.execute("""
            SELECT purpose, action, guest_id FROM consent_events WHERE user_id = ? ORDER BY purpose
        """, (user["id"],)).fetchall()
        self.assertEqual([tuple(row) for row in rows], [
            ("account", "consented", None), ("terms", "accepted", None),
        ])
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM account_audio_consents").fetchone()[0], 0)
        with self.assertRaises(HTTPException) as missing:
            endpoint("legal/audio/token", "POST")(AudioOperation(operation="asr"), signed_in)
        self.assertEqual(missing.exception.status_code, 409)

    def test_v6_migration_preserves_account_history_and_ignores_legacy_approval(self):
        with self.db:
            self.db.execute("DROP TABLE account_audio_consents")
            self.db.execute("PRAGMA user_version=6")
            old = event(self.db, ("audio-consent", "audio", "consented"), 1)
            materials = event(self.db, ("audio-policy", "materials", "confirmed"), 1)
            self.db.execute("INSERT INTO audio_confirmations VALUES (?,?,?,?,?,?,?,0)",
                            (digest("c" * 43), old, materials, digest(self.cookies[0]), 1,
                             AUDIO_PATHS["asr"], int(time()) + 3600))
            store = self.accounts.store
            experiment = store.insert_experiment(self.db, 1, "demo.wav", 1, "test")
            self.db.execute("INSERT INTO quality_results VALUES (?, 'masked', '{}')", (experiment,))
            self.db.execute("INSERT INTO transcripts VALUES (?, 'original', 'demo', 'ru', 'test')", (experiment,))
            store.save_note(1, "test note", experiment, None, db=self.db)
        shared = ("users", "sessions", "consent_events", "legal_documents", "experiments",
                  "quality_results", "transcripts", "notes", "audio_confirmations")
        snapshot = {name: [tuple(row) for row in self.db.execute(f"SELECT * FROM {name}")] for name in shared}
        migrate(self.db)
        self.assertEqual(self.db.execute("PRAGMA user_version").fetchone()[0], 7)
        self.assertEqual(self.db.execute("PRAGMA foreign_key_check").fetchall(), [])
        for name, rows in snapshot.items():
            self.assertEqual([tuple(row) for row in self.db.execute(f"SELECT * FROM {name}")], rows)
        with self.assertRaises(sqlite3.IntegrityError), self.db:
            self.db.execute("INSERT INTO users (name,email,password_hash) VALUES ('Other',' DEMO@example.test ','hash')")
        self.assertEqual(account_audio_status(self.db, 1)["status"], "missing")
        self.assertEqual(self.accounts.legal.consume(self.request(token="c" * 43)), (False, None))
        self.assertEqual(self.grant()["status"], "active")
        self.assertEqual(self.accounts.legal.consume(self.request(token="c" * 43)), (False, 1))
