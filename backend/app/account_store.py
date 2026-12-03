"""SQLite persistence for account metadata. Audio bytes never enter this store."""
from contextlib import contextmanager, nullcontext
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

LEGAL_SCHEMA = """
CREATE TABLE legal_documents (
    document_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version > 0),
    text TEXT NOT NULL, sha256 TEXT NOT NULL, published_at TEXT NOT NULL,
    PRIMARY KEY(document_id, version), UNIQUE(document_id, version, sha256)
);
CREATE TABLE consent_events (
    event_id TEXT PRIMARY KEY, purpose TEXT NOT NULL,
    document_id TEXT NOT NULL, version INTEGER NOT NULL, sha256 TEXT NOT NULL,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, guest_id TEXT,
    action TEXT NOT NULL, created_at TEXT NOT NULL,
    CHECK((user_id IS NULL) <> (guest_id IS NULL)),
    FOREIGN KEY(document_id, version, sha256) REFERENCES legal_documents(document_id, version, sha256)
);
CREATE INDEX consent_subject ON consent_events(user_id, purpose, version);
CREATE INDEX consent_guest ON consent_events(guest_id);
CREATE TABLE audio_confirmations (
    token_hash TEXT PRIMARY KEY,
    consent_event TEXT NOT NULL REFERENCES consent_events(event_id) ON DELETE CASCADE,
    materials_event TEXT NOT NULL REFERENCES consent_events(event_id) ON DELETE CASCADE,
    binding_hash TEXT NOT NULL, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    path TEXT NOT NULL, expires INTEGER NOT NULL, used INTEGER NOT NULL CHECK(used IN (0,1))
);
"""

PRIVACY_SCHEMA = """
CREATE TABLE transcript_preferences (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
);
INSERT INTO transcript_preferences SELECT id, 1 FROM users;
CREATE TABLE account_deletions (id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
CREATE TABLE retained_consent_events (
    event_id TEXT PRIMARY KEY, deletion_id TEXT NOT NULL REFERENCES account_deletions(id),
    purpose TEXT NOT NULL, document_id TEXT NOT NULL, version INTEGER NOT NULL,
    sha256 TEXT NOT NULL, action TEXT NOT NULL, created_at TEXT NOT NULL,
    FOREIGN KEY(document_id, version, sha256) REFERENCES legal_documents(document_id, version, sha256)
);
CREATE INDEX audio_confirmation_expiry ON audio_confirmations(expires);
"""

INTEGRITY_SCHEMA = """
CREATE TABLE experiment_audio (
    experiment_id TEXT NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
    recording TEXT NOT NULL CHECK(recording IN ('original','masked','demasked')),
    sha256 TEXT NOT NULL CHECK(length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
    PRIMARY KEY(experiment_id, recording)
);
CREATE INDEX audio_confirmation_binding ON audio_confirmations(binding_hash);
CREATE INDEX note_owner_date ON notes(user_id, updated_at DESC, id DESC);
"""

TRANSCRIPT_GENERATION_SCHEMA = """
ALTER TABLE users ADD COLUMN transcript_generation INTEGER NOT NULL DEFAULT 0;
"""


ACCOUNT_AUDIO_SCHEMA = """
CREATE TABLE account_audio_consents (
    consent_event TEXT PRIMARY KEY NOT NULL REFERENCES consent_events(event_id) ON DELETE CASCADE,
    materials_event TEXT UNIQUE NOT NULL REFERENCES consent_events(event_id) ON DELETE CASCADE,
    expires INTEGER NOT NULL
);
"""


def normalize_email(value: str) -> str:
    return value.strip().lower()


def migrate(db):
    db.create_function("normalize_email", 1, normalize_email, deterministic=True)
    if db.execute("PRAGMA user_version").fetchone()[0] == 7:
        return
    with db:
        db.execute("BEGIN IMMEDIATE")
        version = db.execute("PRAGMA user_version").fetchone()[0]
        if version == 7:
            return
        if version not in (0, 1, 2, 3, 4, 5, 6):
            raise sqlite3.DatabaseError("Unsupported account database schema")
        for schema in (SCHEMA, LEGAL_SCHEMA, PRIVACY_SCHEMA, INTEGRITY_SCHEMA, TRANSCRIPT_GENERATION_SCHEMA)[version:]:
            for statement in schema.split(";"):
                if statement.strip():
                    db.execute(statement)
        for action in (("UPDATE", "DELETE") if version < 2 else ()):
            db.execute(f"""
                CREATE TRIGGER legal_document_no_{action.lower()}
                BEFORE {action} ON legal_documents
                BEGIN SELECT RAISE(ABORT, 'Published documents are immutable'); END
                """)
        if db.execute("PRAGMA foreign_key_check").fetchone():
            raise sqlite3.IntegrityError("Account database contains invalid foreign keys")
        if version < 6:
            duplicate = db.execute("""
                SELECT 1 FROM users
                GROUP BY normalize_email(email) HAVING count(*) > 1 LIMIT 1
            """).fetchone()
            if duplicate:
                raise sqlite3.DatabaseError("Account database contains duplicate normalized emails")
            db.execute("CREATE UNIQUE INDEX users_normalized_email ON users(normalize_email(email))")
        db.execute(ACCOUNT_AUDIO_SCHEMA)
        db.execute("PRAGMA user_version = 7")


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


class AccountStore:
    def __init__(self, path: Path):
        self.path = path

    @contextmanager
    def connect(self):
        if self.path is None:
            raise OSError("Account storage is not configured")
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
            migrate(db)
            with db:
                yield db
        finally:
            db.close()

    def session(self, token_hash, *, db=None):
        with (self.connect() if db is None else nullcontext(db)) as db:
            return db.execute(
                """SELECT users.id, name, email FROM users JOIN sessions ON users.id = sessions.user_id
                   WHERE token_hash = ? AND expires > ?""", (token_hash, int(time())),
            ).fetchone()

    def experiment(self, user, filename, duration, status, mode=None, selected=None, applied=None, hashes=None, *, db=None):
        with (self.connect() if db is None else nullcontext(db)) as db:
            experiment_id = self.insert_experiment(db, user, filename, duration, status, mode, selected, applied)
            self.insert_hashes(db, experiment_id, hashes or {})
            return experiment_id

    @staticmethod
    def insert_experiment(db, user, filename, duration, status, mode=None, selected=None, applied=None):
        experiment_id = str(uuid4())
        name = (filename or "").replace("\\", "/").rsplit("/", 1)[-1][:255] or "Без названия"
        extension = Path(name).suffix[1:].lower()[:24] or None
        db.execute("INSERT INTO experiments VALUES (?,?,?,?,?,?,?,?,?,?)",
                   (experiment_id, user, name, extension, duration, now(), status, mode, selected, applied))
        return experiment_id

    @staticmethod
    def insert_hashes(db, experiment_id, hashes):
        db.executemany("INSERT INTO experiment_audio VALUES (?,?,?)",
                       ((experiment_id, name, digest) for name, digest in hashes.items()))

    @staticmethod
    def matches_audio(db, user, experiment_id, hashes):
        saved = dict(db.execute("""
            SELECT a.recording, a.sha256 FROM experiment_audio a
            JOIN experiments e ON a.experiment_id = e.id WHERE e.user_id = ? AND e.id = ?
            """, (user, experiment_id)))
        return bool(hashes) and all(saved.get(name) == digest for name, digest in hashes.items())

    def quality(self, user, experiment_id, comparisons, hashes, *, db=None):
        with (self.connect() if db is None else nullcontext(db)) as db:
            if not self.matches_audio(db, user, experiment_id, hashes):
                return False
            for pair, scores in comparisons.items():
                changed = db.execute("""
                    INSERT INTO quality_results
                    SELECT id, ?, ? FROM experiments WHERE user_id = ? AND id = ?
                    ON CONFLICT(experiment_id, pair) DO UPDATE SET scores = excluded.scores
                """, (pair, json.dumps(scores, ensure_ascii=False, allow_nan=False), user, experiment_id)).rowcount
                if not changed:
                    return False
            return True

    def transcript(self, user, experiment_id, filename, duration, recording, result, digest, generation, *, db=None):
        with (self.connect() if db is None else nullcontext(db)) as db:
            if generation != self.transcript_generation(db, user) or not self.saves_transcripts(db, user):
                return True
            if experiment_id is None:
                experiment_id = self.insert_experiment(db, user, filename, duration, "transcription")
                self.insert_hashes(db, experiment_id, {"original": digest})
            elif not self.matches_audio(db, user, experiment_id, {recording: digest}):
                return False
            return bool(db.execute("""
                INSERT INTO transcripts
                SELECT id, ?, ?, ?, ? FROM experiments WHERE user_id = ? AND id = ?
                ON CONFLICT(experiment_id, recording, model) DO UPDATE SET text = excluded.text
            """, (recording, result.model, result.language, result.text, user, experiment_id)).rowcount)

    @staticmethod
    def transcript_generation(db, user):
        return db.execute("SELECT transcript_generation FROM users WHERE id = ?", (user,)).fetchone()[0]

    @staticmethod
    def saves_transcripts(db, user):
        row = db.execute("SELECT enabled FROM transcript_preferences WHERE user_id = ?", (user,)).fetchone()
        return bool(row and row["enabled"])

    @staticmethod
    def delete_account(db, user):
        deletion_id = str(uuid4())
        db.execute("INSERT INTO account_deletions VALUES (?,?)", (deletion_id, now()))
        db.execute("""INSERT INTO retained_consent_events
                      SELECT event_id, ?, purpose, document_id, version, sha256, action, created_at
                      FROM consent_events WHERE user_id = ?""", (deletion_id, user))
        db.execute("DELETE FROM notes WHERE user_id = ?", (user,))
        db.execute("DELETE FROM users WHERE id = ?", (user,))

    @staticmethod
    def overview(db, user):
        return dict(db.execute("""
            SELECT count(*) FILTER (WHERE status='completed') AS processed,
                   count(*) FILTER (WHERE status='test') AS tests,
                   (SELECT count(*) FROM transcripts t JOIN experiments e ON e.id = t.experiment_id
                    WHERE e.user_id = :user) AS transcripts,
                   (SELECT count(*) FROM quality_results q JOIN experiments e ON e.id = q.experiment_id
                    WHERE e.user_id = :user AND EXISTS (
                        SELECT 1 FROM json_each(q.scores) WHERE json_extract(value, '$.status') = 'success'
                    )) AS assessments
            FROM experiments WHERE user_id = :user
            """, {"user": user}).fetchone())

    def dashboard(self, user, *, db=None, limit=20, offset=0, notes_offset=0, linked_notes=False, include_experiments=True,
                  include_notes=True, selected_ids=()):
        with (self.connect() if db is None else nullcontext(db)) as db:
            if not db.in_transaction:
                db.execute("BEGIN")
            rows = db.execute("""SELECT * FROM experiments WHERE user_id = ?
                                 ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?""",
                              (user, limit + 1, offset)).fetchall() if include_experiments else []
            if selected_ids:
                selected_placeholders = ",".join("?" for _ in selected_ids)
                rows = db.execute(f"""SELECT * FROM experiments WHERE user_id = ?
                                      AND id IN ({selected_placeholders})""", (user, *selected_ids)).fetchall()
            more_experiments = len(rows) > limit
            experiments = {row["id"]: dict(row, quality={}, transcripts=[]) for row in rows[:limit]}
            placeholders = ",".join("?" for _ in experiments)
            ids = tuple(experiments)
            for row in db.execute(f"""
                SELECT * FROM quality_results WHERE experiment_id IN ({placeholders})
            """, ids):
                experiments[row["experiment_id"]]["quality"][row["pair"]] = json.loads(row["scores"])
            for row in db.execute(f"""
                SELECT experiment_id, recording, model, language, text
                FROM transcripts WHERE experiment_id IN ({placeholders}) ORDER BY recording, model
            """, ids):
                experiments[row["experiment_id"]]["transcripts"].append(dict(row))
            notes = [dict(row) for row in db.execute(
                """SELECT id, experiment_id, text, created_at, updated_at FROM notes
                   WHERE user_id = ? ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?""",
                (user, limit + 1, notes_offset))] if include_notes else []
            attached = list(db.execute(f"""
                SELECT id, experiment_id, text, created_at, updated_at FROM notes
                WHERE user_id = ? AND experiment_id IN ({placeholders})
                ORDER BY updated_at DESC, id DESC LIMIT ?
            """, (user, *ids, limit + 1))) if linked_notes else []
        for experiment in experiments.values():
            del experiment["user_id"]
        result = {"experiments": list(experiments.values()), "notes": notes[:limit]}
        if more_experiments:
            result["next_offset"] = offset + limit
        if len(notes) > limit:
            result["next_notes_offset"] = notes_offset + limit
        if linked_notes:
            result["linked_notes"] = [dict(row) for row in attached[:limit]]
            if len(attached) > limit:
                result["linked_notes_truncated"] = True
        return result

    @staticmethod
    def experiment_notes(db, user, experiment_id, offset, limit):
        if not db.execute("SELECT 1 FROM experiments WHERE user_id = ? AND id = ?", (user, experiment_id)).fetchone():
            return None
        return [dict(row) for row in db.execute("""
            SELECT id, experiment_id, text, created_at, updated_at FROM notes
            WHERE user_id = ? AND experiment_id = ?
            ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?
        """, (user, experiment_id, limit + 1, offset))]

    def delete_experiment(self, user, experiment_id, *, db=None):
        with (self.connect() if db is None else nullcontext(db)) as db:
            db.execute("UPDATE notes SET experiment_id = NULL WHERE user_id = ? AND experiment_id = ?",
                       (user, experiment_id))
            return bool(db.execute("DELETE FROM experiments WHERE user_id = ? AND id = ?",
                                   (user, experiment_id)).rowcount)

    def save_note(self, user, text, experiment_id, note_id=None, *, db=None):
        timestamp = now()
        with (self.connect() if db is None else nullcontext(db)) as db:
            if not db.in_transaction:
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

    def delete_note(self, user, note_id, *, db=None):
        with (self.connect() if db is None else nullcontext(db)) as db:
            return bool(db.execute("DELETE FROM notes WHERE user_id = ? AND id = ?", (user, note_id)).rowcount)







