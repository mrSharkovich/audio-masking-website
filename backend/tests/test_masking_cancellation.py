import asyncio
from contextlib import contextmanager, closing
import sqlite3
from threading import Event
import unittest
from unittest.mock import patch
from uuid import uuid4

from httpx import ASGITransport, AsyncClient

from app.account import Accounts
from app.account_store import AccountStore, migrate
from app.config import Settings
from app.legal import DOCUMENTS
from app.main import create_app
from app.masking_operations import MaskingOperation, MaskingOperations
from test_api import wav


LEGAL = "/api/account/legal/"
PROCESS = "/api/masking/process"
CANCEL = LEGAL + "audio/masking/cancel"
TOKEN = "X-AudioMask-Audio-Confirmation"


def choice(document):
    item = DOCUMENTS[document]
    return {"confirmed": True, "version": item["version"], "sha256": item["sha256"]}


def synthetic_result(*_):
    return {"duration": 1.0, "_hashes": {}, "test_mode": True, "applied_matrix": 4}


class MaskingCancellationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        uri = f"file:masking-{uuid4()}?mode=memory&cache=shared"

        @contextmanager
        def connect(_):
            with closing(sqlite3.connect(uri, uri=True)) as db:
                db.row_factory = sqlite3.Row
                db.execute("PRAGMA foreign_keys=ON")
                migrate(db)
                with db:
                    yield db

        self.db = self.enterContext(connect(None))
        self.enterContext(patch.object(AccountStore, "connect", connect))
        self.app = create_app(Settings(masking_stub=True))
        self.client = await self.client_for()
        self.user = {"email": "masking@example.test", "password": "synthetic-password"}
        response = await self.client.post("/api/account/register", json={
            **self.user, "name": "Synthetic", "consent": choice("consent"), "terms": choice("terms"),
        })
        self.assertEqual(response.status_code, 201, response.text)
        self.assertEqual((await self.client.post(LEGAL + "audio/consent", json={
            "consent": choice("audio-consent"), "materials": choice("audio-policy"),
        })).status_code, 200)

    async def client_for(self):
        return await self.enterAsyncContext(AsyncClient(
            transport=ASGITransport(app=self.app, client=("127.0.0.1", 12345)),
            base_url="http://localhost", headers={"X-AudioMask-Request": "1"},
        ))

    async def issue(self):
        result = await self.client.post(LEGAL + "audio/token", json={"operation": "masking"})
        self.assertEqual(result.status_code, 201, result.text)
        return {TOKEN: result.json()["token"]}

    async def process(self, headers):
        return await self.client.post(PROCESS, headers=headers, files={"file": ("sample.wav", wav())})

    async def event(self, event):
        self.assertTrue(await asyncio.to_thread(event.wait, 6), "Expected synchronization event")

    def count(self):
        return self.db.execute("SELECT COUNT(*) FROM experiments").fetchone()[0]

    async def test_cancel_before_compute_is_idempotent_and_previous_success_is_preserved(self):
        with patch("app.main.process_upload", side_effect=synthetic_result) as worker:
            old = await self.issue()
            response = await self.process(old)
            self.assertEqual(response.status_code, 200, response.text)
            self.assertTrue(response.json()["experiment_id"])
            self.assertEqual((await self.process(old)).status_code, 403)
            self.assertEqual(self.count(), 1)
            self.assertEqual((await self.client.post(CANCEL, headers=old)).json(), {"status": "completed"})

            current = await self.issue()
            other = await self.client_for()
            self.assertEqual((await other.post("/api/account/login", json=self.user)).status_code, 200)
            self.assertEqual((await other.post(CANCEL, headers=current)).status_code, 404)
            cross_site = await self.client.post(CANCEL, headers={**current, "Sec-Fetch-Site": "cross-site"})
            self.assertEqual(cross_site.status_code, 403)
            for _ in range(2):
                response = await self.client.post(CANCEL, headers=current)
                self.assertEqual(response.json(), {"status": "cancelled"})
            self.assertEqual((await self.process(current)).status_code, 499)
            self.assertEqual(self.count(), 1)

            self.assertEqual((await self.process(await self.issue())).status_code, 200)
            self.assertEqual(self.count(), 2)
            self.assertEqual(worker.call_count, 2)

    async def test_guest_cancel_is_bound_to_guest_cookie_and_survives_revocation(self):
        guest = await self.client_for()
        other = await self.client_for()
        fields = {"consent": choice("audio-consent"), "materials": choice("audio-policy")}
        approval = await guest.post(LEGAL + "audio", json={**fields, "operation": "approval"})
        self.assertEqual(approval.status_code, 201)
        issued = await guest.post(LEGAL + "audio", json={
            **fields, "operation": "masking", "approval": approval.json()["token"],
        })
        self.assertEqual(issued.status_code, 201)
        headers = {TOKEN: issued.json()["token"]}
        self.assertEqual((await other.post(CANCEL, headers=headers)).status_code, 404)
        self.assertEqual((await self.client.post(CANCEL, headers=headers)).status_code, 404)
        self.assertEqual((await guest.delete(LEGAL + "audio")).status_code, 204)
        self.assertEqual((await guest.post(CANCEL, headers=headers)).json(), {"status": "cancelled"})
        self.assertEqual(self.count(), 0)

    async def test_explicit_cancel_interrupts_upload_without_waiting_for_disconnect(self):
        headers = await self.issue()
        request = self.client.build_request("POST", PROCESS, headers=headers)
        receiving = asyncio.Event()
        sent = []

        async def receive():
            receiving.set()
            await asyncio.Future()

        async def send(message):
            sent.append(message)

        with patch("app.main.process_upload", side_effect=synthetic_result) as worker:
            work = asyncio.create_task(self.app({
                "type": "http", "method": "POST", "path": PROCESS, "query_string": b"",
                "scheme": "http", "server": ("localhost", 80), "http_version": "1.1",
                "headers": [(name.lower(), value) for name, value in request.headers.raw],
                "client": ("127.0.0.1", 12345),
            }, receive, send))
            await asyncio.wait_for(receiving.wait(), 6)
            stop = await self.client.post(CANCEL, headers=headers)
            self.assertEqual(stop.json(), {"status": "cancelled"})
            await work
            worker.assert_not_called()
        self.assertEqual(sent[0]["status"], 499)
        self.assertEqual(self.count(), 0)

    async def test_cancel_during_compute_waits_for_cleanup_and_allows_restart(self):
        started, accepted, release = Event(), Event(), Event()
        cancelled = MaskingOperation.cancel

        def mark(operation):
            status = cancelled(operation)
            if status == "cancelled":
                accepted.set()
            return status

        def worker(*args):
            started.set()
            if not release.wait(6):
                raise AssertionError("Worker was not released")
            args[-1]()  # The real executor also raises at its cancellation checkpoint.
            return synthetic_result()

        headers = await self.issue()
        with patch("app.main.process_upload", side_effect=worker), patch.object(MaskingOperation, "cancel", mark):
            work = asyncio.create_task(self.process(headers))
            stop = None
            try:
                await self.event(started)
                stop = asyncio.create_task(self.client.post(CANCEL, headers=headers))
                await self.event(accepted)
                self.assertFalse(stop.done())
            finally:
                release.set()
            self.assertIsNotNone(stop)
            self.assertEqual((await stop).json(), {"status": "cancelled"})
            self.assertEqual((await work).status_code, 499)
        self.assertEqual(self.count(), 0)
        with patch("app.main.process_upload", side_effect=synthetic_result):
            self.assertEqual((await self.process(await self.issue())).status_code, 200)
        self.assertEqual(self.count(), 1)

    async def test_disconnect_after_insert_before_commit_rolls_back(self):
        inserted, accepted, release = Event(), Event(), Event()
        original_record = Accounts.record_if_allowed
        original_cancel = MaskingOperation.cancel
        headers = await self.issue()
        request = self.client.build_request("POST", PROCESS, headers=headers, files={"file": ("sample.wav", wav())})
        payload = await request.aread()
        delivered = False
        sent = []

        def record(accounts, request, operation, args, finalize=None):
            def before_commit(commit):
                inserted.set()
                if not release.wait(6):
                    raise AssertionError("Transaction was not released")
                finalize(commit)
            return original_record(accounts, request, operation, args, before_commit)

        def cancel(operation):
            state = original_cancel(operation)
            accepted.set()
            return state

        async def receive():
            nonlocal delivered
            if not delivered:
                delivered = True
                return {"type": "http.request", "body": payload, "more_body": False}
            await self.event(inserted)
            return {"type": "http.disconnect"}

        async def send(message):
            sent.append(message)

        with patch("app.main.process_upload", side_effect=synthetic_result), \
                patch.object(Accounts, "record_if_allowed", record), patch.object(MaskingOperation, "cancel", cancel):
            work = asyncio.create_task(self.app({
                "type": "http", "method": "POST", "path": PROCESS, "query_string": b"",
                "scheme": "http", "server": ("localhost", 80), "http_version": "1.1",
                "headers": [(name.lower(), value) for name, value in request.headers.raw],
                "client": ("127.0.0.1", 12345),
            }, receive, send))
            try:
                signalled = await asyncio.to_thread(accepted.wait, 6)
            finally:
                release.set()
                await work
            self.assertTrue(signalled, sent)
        self.assertEqual(sent[0]["status"], 499)
        self.assertEqual(self.count(), 0)
        self.assertEqual((await self.client.post(CANCEL, headers=headers)).json(), {"status": "cancelled"})

    async def test_commit_wins_when_cancel_arrives_during_commit(self):
        committing, attempted, release = Event(), Event(), Event()
        original_finalize, original_cancel = MaskingOperation.finalize, MaskingOperation.cancel

        def finalize(operation, commit=None, *, status="completed"):
            def paused_commit():
                committing.set()
                if not release.wait(6):
                    raise AssertionError("Commit was not released")
                commit()
            return original_finalize(operation, paused_commit, status=status)

        def cancel(operation):
            attempted.set()
            return original_cancel(operation)

        headers = await self.issue()
        with patch("app.main.process_upload", side_effect=synthetic_result), \
                patch.object(MaskingOperation, "finalize", finalize), patch.object(MaskingOperation, "cancel", cancel):
            work = asyncio.create_task(self.process(headers))
            stop = None
            try:
                await self.event(committing)
                stop = asyncio.create_task(self.client.post(CANCEL, headers=headers))
                await self.event(attempted)
            finally:
                release.set()
            self.assertEqual((await work).status_code, 200)
            self.assertIsNotNone(stop)
            self.assertEqual((await stop).json(), {"status": "completed"})
        self.assertEqual(self.count(), 1)

    async def test_own_operation_can_be_cancelled_after_audio_consent_is_revoked(self):
        started, accepted, release = Event(), Event(), Event()
        original_cancel = MaskingOperation.cancel

        def cancel(operation):
            state = original_cancel(operation)
            accepted.set()
            return state

        def worker(*args):
            started.set()
            if not release.wait(6):
                raise AssertionError("Worker was not released")
            args[-1]()
            return synthetic_result()

        headers = await self.issue()
        with patch("app.main.process_upload", side_effect=worker), patch.object(MaskingOperation, "cancel", cancel):
            work = asyncio.create_task(self.process(headers))
            stop = None
            try:
                await self.event(started)
                self.assertEqual((await self.client.delete(LEGAL + "audio")).status_code, 204)
                stop = asyncio.create_task(self.client.post(CANCEL, headers=headers))
                await self.event(accepted)
            finally:
                release.set()
            self.assertIsNotNone(stop)
            self.assertEqual((await stop).json(), {"status": "cancelled"})
            self.assertEqual((await work).status_code, 403)  # Existing revoked-consent response guard.
        self.assertEqual(self.count(), 0)


class MaskingRegistryTests(unittest.TestCase):
    def test_limit_expiry_owner_and_single_start(self):
        registry = MaskingOperations(1800, limit=1)
        self.assertTrue(registry.register("one", "owner"))
        self.assertFalse(registry.register("one", "owner"))
        self.assertFalse(registry.register("two", "owner"))
        self.assertIsNone(registry.find("one", "other"))
        operation, started = registry.start("one")
        self.assertTrue(started)
        operation.expires = 0
        self.assertEqual(registry.start("one"), (operation, False))
        self.assertFalse(registry.register("two", "owner"))
        operation.finish()
        operation.expires = 0
        self.assertIsNone(registry.find("one", "owner"))
        self.assertTrue(registry.register("two", "owner"))
