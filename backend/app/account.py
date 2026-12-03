from contextlib import contextmanager
from collections import OrderedDict
from hashlib import pbkdf2_hmac, sha256
from hmac import compare_digest
import json
import re
from secrets import token_bytes, token_urlsafe
import sqlite3
from tempfile import SpooledTemporaryFile
from threading import BoundedSemaphore, Lock
from time import time
from uuid import UUID

from anyio import move_on_after, sleep
from fastapi import APIRouter, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, SecretStr, StrictBool, field_validator
from starlette.concurrency import run_in_threadpool

from .account_store import AccountStore, normalize_email
from .legal import (ACCOUNT_ACTIONS, AUDIO_TTL, DOCUMENTS, AccountAudioChoice, AccountChoices, AudioChoices, AudioOperation,
                    Choice, LegalConfirmations, accept_account, account_audio_status, account_consent_status, cleanup,
                    consent_history, event, grant_account_audio, latest_account_consent, missing_account_documents,
                    context, publish, validate, withdraw_account)
from .masking_operations import MaskingOperations


COOKIE = "audiomask_session"
TTL = 7 * 24 * 3600
HEADER = "x-audiomask-request"
ITERATIONS = 600_000


def token_hash(token):
    return sha256(token.encode()).hexdigest()


def password_hash(password, salt):
    return pbkdf2_hmac("sha256", password.encode(), salt, ITERATIONS).hex()


class Credentials(BaseModel):
    email: str = Field(max_length=254)
    password: SecretStr = Field(min_length=1, max_length=256)

    @field_validator("email", mode="before")
    @classmethod
    def valid_email(cls, value):
        if not isinstance(value, str):
            return value
        email = normalize_email(value)
        if not re.fullmatch(r"[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+", email):
            raise ValueError("Некорректная почта")
        return email


class Profile(BaseModel):
    name: str = Field(min_length=1, max_length=80)

    @field_validator("name")
    @classmethod
    def valid_name(cls, name):
        if not name.strip() or any(ord(char) < 32 for char in name):
            raise ValueError("Некорректное имя")
        return name.strip()


class Registration(Credentials, Profile, AccountChoices):
    password: SecretStr = Field(min_length=12, max_length=256)


class Reauthentication(BaseModel):
    current_password: SecretStr = Field(min_length=1, max_length=256)


class ChangePassword(Reauthentication):
    new_password: SecretStr = Field(min_length=12, max_length=256)


class DeleteAccount(Reauthentication):
    confirmed: StrictBool


class TranscriptPreference(BaseModel):
    enabled: StrictBool


class NoteInput(BaseModel):
    text: str = Field(min_length=1, max_length=10000)
    experiment_id: UUID | None = None

    @field_validator("text")
    @classmethod
    def valid_text(cls, text):
        if not text.strip() or "\x00" in text:
            raise ValueError("Некорректный текст")
        return text.strip()


class Accounts:
    def __init__(self, path, secure_cookie, temp_directory=None):
        self.store = AccountStore(path)
        self.secure_cookie = secure_cookie
        self.temp_directory = temp_directory
        self.attempts = OrderedDict()
        self.lock = Lock()
        self.hash_slots = BoundedSemaphore(4)
        self.legal = LegalConfirmations(self, COOKIE)
        self.masking_operations = MaskingOperations(AUDIO_TTL)
        self.router = self.routes()

    def limit(self, request):
        address = request.client.host if request.client else ""
        current = int(time())
        with self.lock:
            count, expires = self.attempts.get(address, (0, 0))
            if expires <= current:
                count, expires = 0, current + 60
            if count >= 10 or not self.hash_slots.acquire(blocking=False):
                raise HTTPException(429, "Слишком много попыток. Повторите позже.")
            self.attempts[address] = (count + 1, expires)
            self.attempts.move_to_end(address)
            if len(self.attempts) > 4096:
                self.attempts.popitem(last=False)

    def session(self, request, db=None):
        token = request.cookies.get(COOKIE, "")
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
            return None
        return self.store.session(token_hash(token), db=db)

    def require(self, request, db=None, *, consent=False):
        user = self.session(request, db)
        if user is None:
            raise HTTPException(401, "Войдите в личный кабинет.")
        latest = latest_account_consent(db, user["id"]) if consent else None
        if latest and latest["action"] == "withdrawn":
            raise HTTPException(409, "Подтвердите актуальные документы в личном кабинете.")
        return user

    @contextmanager
    def transaction(self, request, *, write=False, consent=False):
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db, self.require(request, db, consent=consent)

    @contextmanager
    def reauthenticate(self, request, password):
        self.limit(request)
        try:
            with self.transaction(request, write=True) as (db, user):
                encoded = db.execute("SELECT password_hash FROM users WHERE id = ?", (user["id"],)).fetchone()[0]
                salt, expected = encoded.split(":")
                if not compare_digest(password_hash(password.get_secret_value(), bytes.fromhex(salt)), expected):
                    raise HTTPException(403, "Текущий пароль неверен.")
                yield db, user["id"]
        finally:
            self.hash_slots.release()

    def set_session(self, db, request, response, user):
        cleanup(db)
        previous = token_hash(request.cookies.get(COOKIE, ""))
        self.revoke_session(db, previous)
        token = token_urlsafe(32)
        db.execute("INSERT INTO sessions VALUES (?,?,?)", (token_hash(token), user, int(time()) + TTL))
        response.set_cookie(COOKIE, token, max_age=TTL, httponly=True, secure=self.secure_cookie,
                            samesite="strict", path="/api")

    @staticmethod
    def revoke_session(db, token):
        db.execute("DELETE FROM audio_confirmations WHERE user_id IS NOT NULL AND binding_hash = ?", (token,))
        db.execute("DELETE FROM sessions WHERE token_hash = ?", (token,))

    def clear_session_cookie(self, response):
        response.delete_cookie(COOKIE, path="/api", secure=self.secure_cookie, httponly=True, samesite="strict")

    def record_if_allowed(self, request, operation, args, finalize=None):
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if not self.legal.valid(db, request):
                return False
            saved = operation(*args, db=db)
            if finalize is not None:
                finalize(db.commit)
            return saved

    async def audio_user(self, request):
        return request.state.audio_user

    async def record(self, request, operation, *args, finalize=None):
        try:
            saved = await run_in_threadpool(self.record_if_allowed, request, operation, args, finalize)
            if saved is False:
                request.state.history_failed = True
            return saved
        except (sqlite3.Error, OSError, ValueError):
            request.state.history_failed = True
            return None

    @staticmethod
    def audio_headers(request):
        headers = {"Cache-Control": "no-store"}
        if getattr(request.state, "history_failed", False):
            headers["X-AudioMask-History"] = "error"
        return headers

    @staticmethod
    def experiment_id(request):
        try:
            return str(UUID(request.headers.get("x-audiomask-experiment", "")))
        except ValueError:
            return None

    def export_pages(self, db, user, field):
        offset = 0
        while True:
            experiments = field == "experiments"
            page = self.store.dashboard(user, db=db, limit=20,
                                        offset=offset if experiments else 0,
                                        notes_offset=0 if experiments else offset,
                                        include_experiments=experiments, include_notes=not experiments)
            yield from page[field]
            next_offset = page.get("next_offset" if experiments else "next_notes_offset")
            if next_offset is None:
                return
            offset = next_offset

    def register_masking(self, request, operation, result):
        if operation == "masking" and not self.masking_operations.register(
            context(result["token"]), request.state.audio_binding,
        ):
            raise HTTPException(503, "Слишком много разрешений на маскирование. Повторите позже.")
        return result

    def masking_for_cancel(self, request):
        token = context(request.headers.get("x-audiomask-audio-confirmation", ""))
        if token is None:
            return None
        with self.store.connect() as db:
            user, binding = self.legal.identity(db, request)
        return self.masking_operations.find(token, (user, binding)) if binding else None

    def routes(self):
        router = APIRouter(prefix="/api/account")

        @router.get("/legal/documents")
        def documents():
            return list(DOCUMENTS.values())

        @router.get("/legal/account")
        def account_documents(request: Request):
            with self.transaction(request) as (db, user):
                return {"missing": missing_account_documents(db, user["id"])}

        @router.post("/legal/account", status_code=204)
        def confirm_account(data: AccountChoices, request: Request):
            for key, _, _ in ACCOUNT_ACTIONS:
                validate(getattr(data, key), key)
            with self.transaction(request, write=True) as (db, user):
                publish(db)
                accept_account(db, user["id"])

        @router.post("/legal/audio", status_code=201)
        def confirm_audio(data: AudioChoices, request: Request, response: Response):
            result = self.legal.issue(data, request, response)
            return self.register_masking(request, data.operation, result)

        @router.get("/legal/audio/status")
        def guest_audio_status(request: Request, response: Response):
            response.headers["Cache-Control"] = "no-store"
            return self.legal.guest_approval_status(request)

        @router.get("/legal/audio/consent")
        def audio_consent(request: Request, response: Response):
            response.headers["Cache-Control"] = "no-store"
            with self.transaction(request) as (db, user):
                status = account_audio_status(db, user["id"])
                status["account_documents_current"] = not missing_account_documents(db, user["id"])
                return status

        @router.post("/legal/audio/consent")
        def grant_audio_consent(data: AccountAudioChoice, request: Request):
            with self.transaction(request, write=True) as (db, user):
                status = grant_account_audio(db, user["id"], data)
                status["account_documents_current"] = not missing_account_documents(db, user["id"])
                return status

        @router.post("/legal/audio/token", status_code=201)
        def account_audio_token(data: AudioOperation, request: Request):
            result = self.legal.issue_account(data, request)
            return self.register_masking(request, data.operation, result)

        @router.post("/legal/audio/masking/cancel")
        async def cancel_masking(request: Request):
            operation = await run_in_threadpool(self.masking_for_cancel, request)
            if operation is None:
                raise HTTPException(404, "Статус обработки недоступен.")
            status = await run_in_threadpool(operation.cancel)
            if status == "cancelled":
                with move_on_after(10):
                    while not operation.done.is_set():
                        await sleep(0.025)
                if not operation.done.is_set():
                    return {"status": "cancelling"}
            return {"status": status}

        @router.post("/legal/account/consent", status_code=204)
        def grant_account_consent(data: Choice, request: Request):
            validate(data, "consent")
            with self.transaction(request, write=True) as (db, user):
                publish(db)
                if "consent" in missing_account_documents(db, user["id"]):
                    event(db, ACCOUNT_ACTIONS[0], user["id"])

        @router.delete("/legal/account", status_code=204)
        def revoke_account_consent(request: Request):
            with self.transaction(request, write=True) as (db, user):
                withdraw_account(db, user["id"])

        @router.delete("/legal/audio", status_code=204)
        def revoke_audio_consent(request: Request):
            with self.store.connect() as db:
                db.execute("BEGIN IMMEDIATE")
                self.legal.withdraw_audio(db, request)

        @router.get("/privacy")
        def privacy(request: Request, offset: int = Query(0, ge=0, le=2_147_483_647)):
            with self.transaction(request) as (db, user):
                events = consent_history(db, user["id"], offset=offset)
                latest = latest_account_consent(db, user["id"])
                return {
                    "consents": events[:50],
                    "next_offset": offset + 50 if len(events) > 50 else None,
                    "account_consent_granted": bool(latest and latest["action"] == "consented"),
                    "missing": missing_account_documents(db, user["id"]),
                    "save_transcripts": self.store.saves_transcripts(db, user["id"]),
                    "account_consent": account_consent_status(db, user["id"]),
                    "audio_consent": account_audio_status(db, user["id"], history=True),
                }

        @router.get("/export")
        def export(request: Request):
            data = SpooledTemporaryFile(max_size=1024 * 1024, dir=self.temp_directory)

            def write(value):
                data.write(json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8"))

            try:
                with self.transaction(request) as (db, user):
                    owner = user["id"]
                    data.write(b'{"profile":')
                    write(dict(user))
                    data.write(b',"save_transcripts":')
                    write(self.store.saves_transcripts(db, owner))
                    for field in ("consents", "experiments", "notes"):
                        data.write(b',')
                        write(field)
                        data.write(b':[')
                        if field == "consents":
                            rows = db.execute("""SELECT event_id, purpose, document_id, version, sha256, action, created_at
                                                 FROM consent_events WHERE user_id = ? ORDER BY rowid DESC""", (owner,))
                            records = (dict(row) for row in rows)
                        else:
                            records = self.export_pages(db, owner, field)
                        for index, record in enumerate(records):
                            if index:
                                data.write(b',')
                            write(record)
                        data.write(b']')
                    data.write(b'}')
                data.seek(0)
            except BaseException:
                data.close()
                raise

            async def download():
                try:
                    while chunk := await run_in_threadpool(data.read, 64 * 1024):
                        yield chunk
                finally:
                    data.close()

            return StreamingResponse(download(), media_type="application/json",
                                     headers={"Content-Disposition": 'attachment; filename="audiomask-data.json"'})

        @router.patch("/privacy/transcripts", status_code=204)
        def change_transcript_preference(data: TranscriptPreference, request: Request):
            with self.transaction(request, write=True, consent=data.enabled) as (db, user):
                if data.enabled and missing_account_documents(db, user["id"]):
                    raise HTTPException(409, "Подтвердите актуальные документы в личном кабинете.")
                db.execute("""INSERT INTO transcript_preferences VALUES (?,?)
                              ON CONFLICT(user_id) DO UPDATE SET enabled = excluded.enabled""",
                           (user["id"], data.enabled))

        @router.delete("/privacy/transcripts", status_code=204)
        def delete_transcripts(request: Request):
            with self.transaction(request, write=True) as (db, user):
                db.execute("UPDATE users SET transcript_generation = transcript_generation + 1 WHERE id = ?",
                           (user["id"],))
                db.execute("""DELETE FROM transcripts WHERE experiment_id IN
                              (SELECT id FROM experiments WHERE user_id = ?)""", (user["id"],))

        @router.post("/password", status_code=204)
        def change_password(data: ChangePassword, request: Request):
            with self.reauthenticate(request, data.current_password) as (db, user):
                salt = token_bytes(16)
                hashed = salt.hex() + ":" + password_hash(data.new_password.get_secret_value(), salt)
                current = token_hash(request.cookies[COOKIE])
                db.execute("UPDATE users SET password_hash = ? WHERE id = ?", (hashed, user))
                db.execute("DELETE FROM audio_confirmations WHERE user_id = ? AND binding_hash != ?", (user, current))
                db.execute("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?", (user, current))

        @router.delete("/profile", status_code=204)
        def delete_account(data: DeleteAccount, request: Request, response: Response):
            if not data.confirmed:
                raise HTTPException(422, "Подтвердите удаление аккаунта.")
            with self.reauthenticate(request, data.current_password) as (db, user):
                self.store.delete_account(db, user)
            self.clear_session_cookie(response)

        @router.get("/session")
        def current(request: Request, response: Response):
            user = self.session(request)
            if user is None and request.cookies.get(COOKIE):
                self.clear_session_cookie(response)
            return dict(user) if user is not None else None

        @router.post("/register", status_code=201)
        def register(data: Registration, request: Request, response: Response):
            for key, _, _ in ACCOUNT_ACTIONS:
                validate(getattr(data, key), key)
            self.limit(request)
            try:
                salt = token_bytes(16)
                hashed = salt.hex() + ":" + password_hash(data.password.get_secret_value(), salt)
                with self.store.connect() as db:
                    db.execute("BEGIN IMMEDIATE")
                    publish(db)
                    try:
                        cursor = db.execute("INSERT INTO users(name,email,password_hash) VALUES (?,?,?)",
                                            (data.name, data.email, hashed))
                    except sqlite3.IntegrityError as exc:
                        if exc.sqlite_errorcode != sqlite3.SQLITE_CONSTRAINT_UNIQUE:
                            raise
                        raise HTTPException(409, "Эта электронная почта уже используется.") from None
                    user_id = cursor.lastrowid
                    accept_account(db, user_id)
                    self.set_session(db, request, response, user_id)
            finally:
                self.hash_slots.release()
            return {"id": user_id, "name": data.name, "email": data.email}

        @router.post("/login")
        def login(data: Credentials, request: Request, response: Response):
            self.limit(request)
            try:
                with self.store.connect() as db:
                    user = db.execute("SELECT * FROM users WHERE normalize_email(email) = ?", (data.email,)).fetchone()
                    salt, stored = user["password_hash"].split(":") if user else ("00" * 16, "00" * 32)
                    valid = compare_digest(password_hash(data.password.get_secret_value(), bytes.fromhex(salt)), stored)
                    if not valid or user is None:
                        raise HTTPException(401, "Неверная электронная почта или пароль.")
                    db.execute("BEGIN IMMEDIATE")
                    current = db.execute(
                        "SELECT id, name, email FROM users WHERE id = ? AND normalize_email(email) = ? AND password_hash = ?",
                        (user["id"], data.email, user["password_hash"]),
                    ).fetchone()
                    if current is None:
                        raise HTTPException(401, "Неверная электронная почта или пароль.")
                    self.set_session(db, request, response, current["id"])
                    return {key: current[key] for key in ("id", "name", "email")}
            finally:
                self.hash_slots.release()

        @router.post("/logout", status_code=204)
        def logout(request: Request, response: Response):
            with self.store.connect() as db:
                db.execute("BEGIN IMMEDIATE")
                self.revoke_session(db, token_hash(request.cookies.get(COOKIE, "")))
            self.clear_session_cookie(response)

        @router.patch("/profile")
        def profile(data: Profile, request: Request):
            with self.transaction(request, write=True, consent=True) as (db, user):
                db.execute("UPDATE users SET name = ? WHERE id = ?", (data.name, user["id"]))
            return dict(user, name=data.name)

        @router.get("/experiments/selection")
        def selected_experiments(request: Request, ids: list[UUID] = Query(min_length=1, max_length=50)):
            with self.transaction(request) as (db, user):
                return self.store.dashboard(user["id"], db=db, limit=50, linked_notes=True,
                                            include_experiments=False, include_notes=False,
                                            selected_ids=tuple(map(str, ids)))

        @router.get("/dashboard")
        def dashboard(request: Request, offset: int = Query(0, ge=0, le=2_147_483_647),
                      notes_offset: int = Query(0, ge=0, le=2_147_483_647),
                      limit: int = Query(20, ge=1, le=50), linked_notes: bool = False, summary: bool = False):
            with self.transaction(request) as (db, user):
                page = self.store.dashboard(user["id"], db=db, limit=limit, offset=offset,
                                            notes_offset=notes_offset, linked_notes=linked_notes)
                if summary:
                    page["summary"] = self.store.overview(db, user["id"])
                return page

        @router.get("/experiments/{experiment_id}/notes")
        def experiment_notes(experiment_id: UUID, request: Request,
                             offset: int = Query(0, ge=0, le=2_147_483_647),
                             limit: int = Query(20, ge=1, le=50)):
            with self.transaction(request) as (db, user):
                notes = self.store.experiment_notes(db, user["id"], str(experiment_id), offset, limit)
                if notes is None:
                    raise HTTPException(404, "Эксперимент не найден.")
                return {"notes": notes[:limit], "next_offset": offset + limit if len(notes) > limit else None}

        @router.delete("/experiments/{experiment_id}", status_code=204)
        def delete_experiment(experiment_id: UUID, request: Request):
            with self.transaction(request, write=True) as (db, user):
                if not self.store.delete_experiment(user["id"], str(experiment_id), db=db):
                    raise HTTPException(404, "Эксперимент не найден.")

        def save_note(data, request, note_id=None):
            experiment_id = str(data.experiment_id) if data.experiment_id else None
            with self.transaction(request, write=True, consent=True) as (db, user):
                saved = self.store.save_note(user["id"], data.text, experiment_id, note_id, db=db)
            if saved is None:
                raise HTTPException(404, "Заметка или эксперимент не найдены.")
            return {"id": saved}

        @router.post("/notes", status_code=201)
        def create_note(data: NoteInput, request: Request):
            return save_note(data, request)

        @router.patch("/notes/{note_id}")
        def update_note(note_id: UUID, data: NoteInput, request: Request):
            return save_note(data, request, str(note_id))

        @router.delete("/notes/{note_id}", status_code=204)
        def delete_note(note_id: UUID, request: Request):
            with self.transaction(request, write=True) as (db, user):
                if not self.store.delete_note(user["id"], str(note_id), db=db):
                    raise HTTPException(404, "Заметка не найдена.")

        return router







