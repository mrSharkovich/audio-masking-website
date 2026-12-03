from contextlib import closing, contextmanager
import sqlite3
from time import time
import unittest

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.account import Accounts, COOKIE, token_hash
from app.account_store import migrate


class ExperimentNotesTests(unittest.TestCase):
    def setUp(self):
        self.db = self.enterContext(closing(sqlite3.connect(":memory:", check_same_thread=False)))
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys=ON")
        migrate(self.db)
        self.accounts = Accounts(None, False)
        self.accounts.store.connect = self.connect
        self.owner_cookie, self.other_cookie = "a" * 43, "b" * 43
        with self.db:
            self.db.executemany("INSERT INTO users (id,name,email,password_hash) VALUES (?,?,?,'hash')",
                                [(1, "Owner", "one@example.test"), (2, "Other", "two@example.test")])
            self.db.executemany("INSERT INTO sessions VALUES (?,?,?)", [
                (token_hash(self.owner_cookie), 1, int(time()) + 3600),
                (token_hash(self.other_cookie), 2, int(time()) + 3600),
            ])
            store = self.accounts.store
            self.experiment = store.insert_experiment(self.db, 1, "synthetic.wav", 1, "test")
            store.save_note(1, "First", self.experiment, db=self.db)
            store.save_note(1, "Second", self.experiment, db=self.db)
            store.save_note(1, "Independent", None, db=self.db)
            self.db.execute("INSERT INTO quality_results VALUES (?, 'masked', '{}')", (self.experiment,))
        app = FastAPI()
        app.include_router(self.accounts.router)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.path = f"/api/account/experiments/{self.experiment}/notes"

    @contextmanager
    def connect(self):
        with self.db:
            yield self.db

    @staticmethod
    def headers(cookie):
        return {"Cookie": f"{COOKIE}={cookie}"}

    def test_owner_gets_bounded_linked_notes_other_account_gets_no_data(self):
        owner = self.headers(self.owner_cookie)
        first = self.client.get(self.path, params={"limit": 1}, headers=owner)
        self.assertEqual(first.status_code, 200)
        page = first.json()
        self.assertEqual(len(page["notes"]), 1)
        self.assertEqual(page["next_offset"], 1)
        second = self.client.get(self.path, params={"limit": 1, "offset": 1}, headers=owner)
        self.assertEqual(second.status_code, 200)
        self.assertIsNone(second.json()["next_offset"])
        self.assertEqual({page["notes"][0]["text"], second.json()["notes"][0]["text"]}, {"First", "Second"})
        self.assertEqual(self.client.get(self.path, params={"limit": 51}, headers=owner).status_code, 422)
        self.assertEqual(self.client.get(self.path, headers=self.headers(self.other_cookie)).status_code, 404)
        self.assertEqual(self.client.get(self.path).status_code, 401)

    def test_deletion_cascades_results_and_detaches_notes(self):
        owner = self.headers(self.owner_cookie)
        response = self.client.delete(self.path.removesuffix("/notes"), headers=owner)
        self.assertEqual(response.status_code, 204)
        self.assertEqual(self.client.get(self.path, headers=owner).status_code, 404)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM quality_results").fetchone()[0], 0)
        self.assertEqual({tuple(row) for row in self.db.execute("SELECT experiment_id, text FROM notes")},
                         {(None, "First"), (None, "Second"), (None, "Independent")})
