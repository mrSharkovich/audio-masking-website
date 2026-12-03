"""Publication and confirmation records for the demo."""
from hashlib import sha256
from pathlib import Path
import re
from secrets import token_urlsafe
from time import time
from typing import Literal
from uuid import uuid4

from fastapi import HTTPException, Request, Response
from pydantic import BaseModel, Field, StrictBool

from .account_store import now


GUEST_COOKIE = "audiomask_guest"
AUDIO_TTL = 1800
ACCOUNT_AUDIO_TTL = 365 * 24 * 60 * 60
AUDIO_PATHS = {
    "masking": "/api/masking/process",
    "quality": "/api/quality/evaluate",
    "asr": "/api/asr/transcribe",
}
RELEASES = {
    "privacy": ("Политика обработки персональных данных", 4, "2026-12-02", "privacy-v4.txt"),
    "consent": ("Согласие на обработку данных аккаунта", 2, "2026-11-30"),
    "audio-consent": ("Согласие на обработку собственных данных в аудио", 3, "2026-12-02", "audio-consent-v3.txt"),
    "terms": ("Пользовательское соглашение", 1, "2026-11-30"),
    "audio-policy": ("Правила обработки аудиозаписей", 2, "2026-12-02", "audio-policy-v2.txt"),
}


def digest(value):
    return sha256(value.encode("utf-8")).hexdigest()


def publication(document_id, title, version, published_at, filename=None):
    text = (Path(__file__).parent / "legal_documents" / (filename or f"{document_id}.txt")).read_text(encoding="utf-8")
    return dict(document_id=document_id, title=title, version=version, text=text,
                sha256=digest(text), published_at=published_at)


DOCUMENTS = {key: publication(key, *release) for key, release in RELEASES.items()}
ACCOUNT_ACTIONS = (("consent", "account", "consented"), ("terms", "terms", "accepted"))
AUDIO_ACTIONS = (("audio-consent", "audio", "consented"), ("audio-policy", "materials", "confirmed"))


class Choice(BaseModel):
    confirmed: StrictBool
    version: int = Field(strict=True, ge=1)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


class AccountChoices(BaseModel):
    consent: Choice
    terms: Choice


class AccountAudioChoice(BaseModel):
    consent: Choice
    materials: Choice


class AudioOperation(BaseModel):
    operation: Literal["masking", "quality", "asr"]


class AudioChoices(AccountAudioChoice):
    operation: Literal["approval", "masking", "quality", "asr"]
    approval: str | None = None


def publish(db):
    for item in DOCUMENTS.values():
        values = tuple(item[key] for key in ("document_id", "version", "text", "sha256", "published_at"))
        db.execute("INSERT OR IGNORE INTO legal_documents VALUES (?,?,?,?,?)", values)
        saved = db.execute("""
            SELECT document_id, version, text, sha256, published_at FROM legal_documents
            WHERE document_id = ? ORDER BY version DESC LIMIT 1
            """, (item["document_id"],)).fetchone()
        if tuple(saved) != values:
            raise HTTPException(409, "Редакции документов не совпадают с хранилищем.")


def validate(choice, key):
    document = DOCUMENTS[key]
    if not choice.confirmed or (choice.version, choice.sha256) != (document["version"], document["sha256"]):
        raise HTTPException(409, "Подтвердите актуальную редакцию документа.")


def event(db, spec, user, guest=None):
    key, purpose, action = spec
    item = DOCUMENTS[key]
    event_id = str(uuid4())
    db.execute("INSERT INTO consent_events VALUES (?,?,?,?,?,?,?,?,?)",
               (event_id, purpose, key, item["version"], item["sha256"], user, guest, action, now()))
    return event_id


def missing_account_documents(db, user):
    missing = []
    for key, purpose, action in ACCOUNT_ACTIONS:
        item = DOCUMENTS[key]
        latest = db.execute("""
            SELECT action, version, sha256 FROM consent_events WHERE user_id = ? AND purpose = ?
            ORDER BY rowid DESC LIMIT 1
            """, (user, purpose)).fetchone()
        if latest is None or tuple(latest) != (action, item["version"], item["sha256"]):
            missing.append(key)
    return missing


def accept_account(db, user):
    missing = missing_account_documents(db, user)
    for spec in ACCOUNT_ACTIONS:
        if spec[0] in missing:
            event(db, spec, user)


def consent_history(db, user, limit=51, offset=0):
    return [dict(row) for row in db.execute("""
        SELECT event_id, purpose, document_id, version, sha256, action, created_at
        FROM consent_events WHERE user_id = ? ORDER BY rowid DESC LIMIT ? OFFSET ?
        """, (user, limit, offset))]


def recent_consent(db, user, purpose):
    return [dict(row) for row in db.execute("""
        SELECT event_id, action, version, created_at FROM consent_events
        WHERE user_id = ? AND purpose = ? ORDER BY rowid DESC LIMIT 3
        """, (user, purpose))]


def account_consent_status(db, user):
    history = recent_consent(db, user, "account")
    latest = history[0] if history else None
    status = ("missing" if latest is None else "withdrawn" if latest["action"] == "withdrawn"
              else "outdated" if "consent" in missing_account_documents(db, user) else "active")
    return {"status": status, "at": latest["created_at"] if latest else None, "history": history}


def account_audio_state(db, user):
    latest = db.execute("""
        SELECT c.event_id, c.action, c.created_at, c.version, c.sha256,
               g.materials_event, g.expires, m.version AS rules_version, m.sha256 AS rules_hash
        FROM consent_events c
        LEFT JOIN account_audio_consents g ON g.consent_event = c.event_id
        LEFT JOIN consent_events m ON m.event_id = g.materials_event AND m.user_id = c.user_id
        WHERE c.user_id = ? AND c.purpose = 'audio-account'
        ORDER BY c.rowid DESC LIMIT 1
        """, (user,)).fetchone()
    if latest is None:
        return "missing", None
    if latest["action"] == "withdrawn":
        return "withdrawn", latest
    consent, rules = (DOCUMENTS[spec[0]] for spec in AUDIO_ACTIONS)
    if ((latest["version"], latest["sha256"]) != (consent["version"], consent["sha256"])
            or (latest["rules_version"], latest["rules_hash"]) != (rules["version"], rules["sha256"])):
        return "outdated", latest
    if latest["expires"] <= int(time()):
        return "expired", latest
    return "active", latest


def account_audio_status(db, user, *, history=False):
    status, latest = account_audio_state(db, user)
    result = {"status": status, "at": latest["created_at"] if latest else None,
              "expires": latest["expires"] if latest else None}
    if status == "active":
        result["grant_id"] = latest["event_id"]
    if history:
        result["history"] = recent_consent(db, user, "audio-account")
    return result


def grant_account_audio(db, user, data):
    validate(data.consent, "audio-consent")
    validate(data.materials, "audio-policy")
    publish(db)
    if account_audio_state(db, user)[0] != "active":
        consent = event(db, ("audio-consent", "audio-account", "consented"), user)
        materials = event(db, ("audio-policy", "audio-account-rules", "confirmed"), user)
        db.execute("INSERT INTO account_audio_consents VALUES (?,?,?)",
                   (consent, materials, int(time()) + ACCOUNT_AUDIO_TTL))
    return account_audio_status(db, user)


def latest_account_consent(db, user):
    return db.execute("""
        SELECT version, sha256, action FROM consent_events
        WHERE user_id = ? AND purpose = 'account' ORDER BY rowid DESC LIMIT 1
        """, (user,)).fetchone()


def withdraw_account(db, user):
    latest = latest_account_consent(db, user)
    if latest and latest["action"] != "withdrawn":
        db.execute("""INSERT INTO consent_events VALUES (?, 'account', 'consent', ?, ?, ?, NULL, 'withdrawn', ?)""",
                   (str(uuid4()), latest["version"], latest["sha256"], user, now()))
    db.execute("DELETE FROM audio_confirmations WHERE user_id = ?", (user,))


def cleanup(db):
    current = int(time())
    db.execute("DELETE FROM audio_confirmations WHERE expires <= ?", (current,))
    db.execute("DELETE FROM sessions WHERE expires <= ?", (current,))
    db.execute("""DELETE FROM audio_confirmations WHERE user_id IS NOT NULL AND NOT EXISTS
                  (SELECT 1 FROM sessions WHERE token_hash = binding_hash
                   AND sessions.user_id = audio_confirmations.user_id)""")


def context(value):
    return digest(value) if re.fullmatch(r"[A-Za-z0-9_-]{43}", value) else None


def active_guest_approval(db, token, binding, current):
    consent, rules = (DOCUMENTS[spec[0]] for spec in AUDIO_ACTIONS)
    return db.execute("""
        SELECT a.consent_event, a.materials_event, a.expires FROM audio_confirmations a
        JOIN consent_events c ON c.event_id = a.consent_event
        JOIN consent_events m ON m.event_id = a.materials_event
        WHERE a.token_hash = ? AND a.binding_hash = ? AND a.user_id IS NULL
          AND a.path = 'approval' AND a.expires > ?
          AND c.version = ? AND c.sha256 = ? AND m.version = ? AND m.sha256 = ?
        """, (token, binding, current, consent["version"], consent["sha256"],
              rules["version"], rules["sha256"])).fetchone()


class LegalConfirmations:
    def __init__(self, accounts, session_cookie):
        self.accounts = accounts
        self.session_cookie = session_cookie

    def identity(self, db, request):
        session = context(request.cookies.get(self.session_cookie, ""))
        if session:
            row = db.execute("SELECT user_id FROM sessions WHERE token_hash = ? AND expires > ?",
                             (session, int(time()))).fetchone()
            if row:
                return row["user_id"], session
        if request.cookies.get(self.session_cookie):
            raise HTTPException(401, "Сессия истекла. Войдите снова или выйдите из кабинета.")
        return None, context(request.cookies.get(GUEST_COOKIE, ""))

    def issue_account(self, data: AudioOperation, request: Request):
        token = token_urlsafe(32)
        with self.accounts.transaction(request, write=True) as (db, user):
            user_id = user["id"]
            publish(db)
            if missing_account_documents(db, user_id):
                raise HTTPException(409, "Примите актуальные документы в личном кабинете.")
            status, grant = account_audio_state(db, user_id)
            if status != "active":
                raise HTTPException(409, "Предоставьте действующее согласие на обработку аудиозаписей.")
            binding = context(request.cookies[self.session_cookie])
            db.execute("INSERT INTO audio_confirmations VALUES (?,?,?,?,?,?,?,0)",
                       (digest(token), grant["event_id"], grant["materials_event"], binding, user_id,
                        AUDIO_PATHS[data.operation], min(grant["expires"], int(time()) + AUDIO_TTL)))
        request.state.audio_binding = (user_id, binding)
        return {"token": token}

    def issue(self, data: AudioChoices, request: Request, response: Response):
        validate(data.consent, "audio-consent")
        validate(data.materials, "audio-policy")
        token = token_urlsafe(32)
        with self.accounts.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            cleanup(db)
            publish(db)
            user, binding = self.identity(db, request)
            if user is not None:
                raise HTTPException(409, "Для аккаунта используйте отдельное согласие на обработку аудиозаписей.")
            expires = int(time()) + AUDIO_TTL
            if data.operation != "approval":
                approval = active_guest_approval(db, context(data.approval or ""), binding, int(time()))
                if not approval:
                    raise HTTPException(409, "Подтвердите обработку аудио и право на материалы заново.")
                consent, materials, expires = approval
            if data.operation == "approval":
                guest = request.cookies.get(GUEST_COOKIE, "")
                if binding is None or not db.execute(
                    "SELECT 1 FROM consent_events WHERE guest_id = ? LIMIT 1", (binding,)
                ).fetchone():
                    guest = token_urlsafe(32)
                    binding = digest(guest)
                response.set_cookie(GUEST_COOKIE, guest, max_age=AUDIO_TTL, httponly=True,
                                    secure=self.accounts.secure_cookie, samesite="strict", path="/api")
            if data.operation == "approval":
                consent, materials = (event(db, spec, None, binding) for spec in AUDIO_ACTIONS)
            db.execute("INSERT INTO audio_confirmations VALUES (?,?,?,?,?,?,?,0)",
                       (digest(token), consent, materials, binding, user, AUDIO_PATHS.get(data.operation, "approval"),
                        expires))
        request.state.audio_binding = (user, binding)
        return {"token": token, "expires": expires} if data.operation == "approval" else {"token": token}

    def guest_approval_status(self, request):
        token = context(request.headers.get("x-audiomask-audio-confirmation", ""))
        if token is None:
            return {"active": False}
        with self.accounts.store.connect() as db:
            user, binding = self.identity(db, request)
            approval = None if user is not None else active_guest_approval(db, token, binding, int(time()))
        return {"active": approval is not None}

    def consume(self, request):
        token = context(request.headers.get("x-audiomask-audio-confirmation", ""))
        if token is None:
            return False, None
        consent, materials = (DOCUMENTS[spec[0]] for spec in AUDIO_ACTIONS)
        with self.accounts.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            publish(db)
            user, binding = self.identity(db, request)
            if binding is None:
                return False, None
            grant = self.current_grant(db, user)
            if user is not None and grant is None:
                return False, None
            changed = db.execute("""
                UPDATE audio_confirmations SET used = 1
                WHERE token_hash = ? AND binding_hash = ? AND user_id IS ? AND path = ?
                AND used = 0 AND expires > ?
                AND consent_event = COALESCE(?, consent_event)
                AND materials_event = COALESCE(?, materials_event)
                AND consent_event IN (SELECT event_id FROM consent_events
                    WHERE document_id = 'audio-consent' AND version = ? AND sha256 = ?)
                AND materials_event IN (SELECT event_id FROM consent_events
                    WHERE document_id = 'audio-policy' AND version = ? AND sha256 = ?)
                """, (token, binding, user, request.url.path, int(time()),
                      grant["event_id"] if grant else None, grant["materials_event"] if grant else None,
                      consent["version"], consent["sha256"], materials["version"], materials["sha256"])).rowcount
            if changed:
                request.state.audio_token = token
                if user is not None and request.url.path == AUDIO_PATHS["asr"]:
                    request.state.transcript_generation = self.accounts.store.transcript_generation(db, user)
            return bool(changed), user

    @staticmethod
    def current_grant(db, user):
        if user is None or missing_account_documents(db, user):
            return None
        status, grant = account_audio_state(db, user)
        return grant if status == "active" else None

    def valid(self, db, request):
        try:
            user, binding = self.identity(db, request)
        except HTTPException:
            return False
        if binding is None or user != request.state.audio_user:
            return False
        grant = self.current_grant(db, user)
        if user is not None and grant is None:
            return False
        return bool(db.execute("""
            SELECT 1 FROM audio_confirmations a
            JOIN consent_events c ON c.event_id = a.consent_event
            JOIN consent_events m ON m.event_id = a.materials_event
            WHERE token_hash = ? AND binding_hash = ? AND a.user_id IS ?
              AND used = 1 AND expires > ?
              AND a.consent_event = COALESCE(?, a.consent_event)
              AND a.materials_event = COALESCE(?, a.materials_event)
              AND c.version = ? AND c.sha256 = ? AND m.version = ? AND m.sha256 = ?
            """, (request.state.audio_token, binding, user, int(time()),
                  grant["event_id"] if grant else None, grant["materials_event"] if grant else None,
                  DOCUMENTS["audio-consent"]["version"], DOCUMENTS["audio-consent"]["sha256"],
                  DOCUMENTS["audio-policy"]["version"], DOCUMENTS["audio-policy"]["sha256"])).fetchone())

    def active(self, request):
        with self.accounts.store.connect() as db:
            db.execute("BEGIN")
            return self.valid(db, request)

    def withdraw_audio(self, db, request):
        user, binding = self.identity(db, request)
        if user is not None:
            _, latest = account_audio_state(db, user)
            if latest is not None and latest["action"] != "withdrawn":
                db.execute("INSERT INTO consent_events VALUES (?,?,?,?,?,?,?,?,?)",
                           (str(uuid4()), "audio-account", "audio-consent", latest["version"], latest["sha256"],
                            user, None, "withdrawn", now()))
            db.execute("DELETE FROM audio_confirmations WHERE user_id = ?", (user,))
            return
        for row in db.execute("""
            SELECT DISTINCT c.* FROM consent_events c JOIN audio_confirmations a ON a.consent_event = c.event_id
            WHERE a.user_id IS NULL AND a.binding_hash = ? AND a.expires > ?
            """, (binding, int(time()))).fetchall():
            db.execute("INSERT INTO consent_events VALUES (?,?,?,?,?,?,?,?,?)",
                       (str(uuid4()), "audio", row["document_id"], row["version"], row["sha256"],
                        None, row["guest_id"], "withdrawn", now()))
        db.execute("DELETE FROM audio_confirmations WHERE user_id IS NULL AND binding_hash = ?", (binding,))








