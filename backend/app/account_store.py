"""SQLite persistence for account metadata. Audio bytes never enter this store."""
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
from time import time
from uuid import uuid4


SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires);
CREATE TABLE IF NOT EXISTS experiments (
    id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    filename TEXT NOT NULL, format TEXT, duration REAL, created_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('completed','test','failed','cancelled','transcription')),
    mode TEXT, selected_matrix INTEGER, applied_matrix INTEGER,
    UNIQUE(user_id, id)
);
CREATE INDEX IF NOT EXISTS experiment_owner_date ON experiments(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS quality_results (
    experiment_id TEXT NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
    pair TEXT NOT NULL CHECK(pair IN ('masked','demasked','masked_demasked')),
    scores TEXT NOT NULL, PRIMARY KEY(experiment_id, pair)
);
CREATE TABLE IF NOT EXISTS transcripts (
    experiment_id TEXT NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
    recording TEXT NOT NULL CHECK(recording IN ('original','masked','demasked')),
    model TEXT NOT NULL, language TEXT NOT NULL, text TEXT NOT NULL,
    PRIMARY KEY(experiment_id, recording, model)
);
CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    experiment_id TEXT, text TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    FOREIGN KEY(user_id, experiment_id) REFERENCES experiments(user_id, id)
);
CREATE INDEX IF NOT EXISTS note_owner_experiment ON notes(user_id, experiment_id);
"""


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


class AccountStore:
    def __init__(self, path: Path):
        self.path = path

    @contextmanager
    def connect(self):
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        except FileExistsError:
            pass
        else:
            os.close(fd)
        db = sqlite3.connect(self.path)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA foreign_keys = ON")
            if not db.execute("PRAGMA user_version").fetchone()[0]:
                db.executescript(SCHEMA + "PRAGMA user_version = 1;")
            with db:
                yield db
        finally:
            db.close()

    def session(self, token_hash):
        with self.connect() as db:
            return db.execute(
                """SELECT users.id, name, email FROM users JOIN sessions ON users.id = sessions.user_id
                   WHERE token_hash = ? AND expires > ?""", (token_hash, int(time())),
            ).fetchone()

    def experiment(self, user, filename, duration, status, mode=None, selected=None, applied=None):
        with self.connect() as db:
            return self.insert_experiment(db, user, filename, duration, status, mode, selected, applied)

    @staticmethod
    def insert_experiment(db, user, filename, duration, status, mode=None, selected=None, applied=None):
        experiment_id = str(uuid4())
        name = (filename or "").replace("\\", "/").rsplit("/", 1)[-1][:255] or "Без названия"
        extension = Path(name).suffix[1:].lower()[:24] or None
        db.execute("INSERT INTO experiments VALUES (?,?,?,?,?,?,?,?,?,?)",
                   (experiment_id, user, name, extension, duration, now(), status, mode, selected, applied))
        return experiment_id

    def quality(self, user, experiment_id, comparisons):
        with self.connect() as db:
            for pair, scores in comparisons.items():
                changed = db.execute("""
                    INSERT INTO quality_results
                    SELECT id, ?, ? FROM experiments WHERE user_id = ? AND id = ?
                    ON CONFLICT(experiment_id, pair) DO UPDATE SET scores = excluded.scores
                """, (pair, json.dumps(scores, ensure_ascii=False, allow_nan=False), user, experiment_id)).rowcount
                if not changed:
                    return False
            return True

    def transcript(self, user, experiment_id, filename, duration, recording, result):
        with self.connect() as db:
            if experiment_id is None:
                experiment_id = self.insert_experiment(db, user, filename, duration, "transcription")
            return bool(db.execute("""
                INSERT INTO transcripts
                SELECT id, ?, ?, ?, ? FROM experiments WHERE user_id = ? AND id = ?
                ON CONFLICT(experiment_id, recording, model) DO UPDATE SET text = excluded.text
            """, (recording, result.model, result.language, result.text, user, experiment_id)).rowcount)

    def dashboard(self, user):
        with self.connect() as db:
            db.execute("BEGIN")
            experiments = {row["id"]: dict(row, quality={}, transcripts=[]) for row in db.execute(
                "SELECT * FROM experiments WHERE user_id = ? ORDER BY created_at DESC, id DESC", (user,))}
            for row in db.execute("""
                SELECT q.* FROM quality_results q JOIN experiments e ON e.id = q.experiment_id
                WHERE e.user_id = ?
            """, (user,)):
                experiments[row["experiment_id"]]["quality"][row["pair"]] = json.loads(row["scores"])
            for row in db.execute("""
                SELECT t.experiment_id, recording, model, language, text
                FROM transcripts t JOIN experiments e ON e.id = t.experiment_id WHERE e.user_id = ?
                ORDER BY recording, model
            """, (user,)):
                experiments[row["experiment_id"]]["transcripts"].append(dict(row))
            notes = [dict(row) for row in db.execute(
                """SELECT id, experiment_id, text, created_at, updated_at FROM notes
                   WHERE user_id = ? ORDER BY updated_at DESC, id DESC""", (user,))]
        for experiment in experiments.values():
            del experiment["user_id"]
        return {"experiments": list(experiments.values()), "notes": notes}

    def delete_experiment(self, user, experiment_id):
        with self.connect() as db:
            db.execute("UPDATE notes SET experiment_id = NULL WHERE user_id = ? AND experiment_id = ?",
                       (user, experiment_id))
            return bool(db.execute("DELETE FROM experiments WHERE user_id = ? AND id = ?",
                                   (user, experiment_id)).rowcount)

    def save_note(self, user, text, experiment_id, note_id=None):
        timestamp = now()
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if experiment_id and not db.execute(
                "SELECT 1 FROM experiments WHERE user_id = ? AND id = ?", (user, experiment_id)
            ).fetchone():
                return None
            if note_id is None:
                note_id = str(uuid4())
                db.execute("INSERT INTO notes VALUES (?,?,?,?,?,?)",
                           (note_id, user, experiment_id, text, timestamp, timestamp))
            else:
                changed = db.execute("""UPDATE notes SET experiment_id = ?, text = ?, updated_at = ?
                                        WHERE user_id = ? AND id = ?""",
                                     (experiment_id, text, timestamp, user, note_id)).rowcount
                if not changed:
                    return None
            return note_id

    def delete_note(self, user, note_id):
        with self.connect() as db:
            return bool(db.execute("DELETE FROM notes WHERE user_id = ? AND id = ?", (user, note_id)).rowcount)

