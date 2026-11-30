from collections import OrderedDict
from hashlib import pbkdf2_hmac, sha256
from hmac import compare_digest
import re
from secrets import token_bytes, token_urlsafe
import sqlite3
from threading import BoundedSemaphore, Lock
from time import time
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field, SecretStr, field_validator
from starlette.concurrency import run_in_threadpool

from .account_store import AccountStore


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

    @field_validator("email")
    @classmethod
    def valid_email(cls, value):
        email = value.strip().lower()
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


class Registration(Credentials, Profile):
    password: SecretStr = Field(min_length=12, max_length=256)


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
    def __init__(self, path, secure_cookie):
        self.store = AccountStore(path)
        self.secure_cookie = secure_cookie
        self.attempts = OrderedDict()
        self.lock = Lock()
        self.hash_slots = BoundedSemaphore(4)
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

    def session(self, request):
        token = request.cookies.get(COOKIE, "")
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
            return None
        return self.store.session(token_hash(token))

    def require(self, request):
        user = self.session(request)
        if user is None:
            raise HTTPException(401, "Войдите в личный кабинет.")
        return user

    def set_session(self, db, request, response, user):
        db.execute("DELETE FROM sessions WHERE expires <= ? OR token_hash = ?",
                   (int(time()), token_hash(request.cookies.get(COOKIE, ""))))
        token = token_urlsafe(32)
        db.execute("INSERT INTO sessions VALUES (?,?,?)", (token_hash(token), user, int(time()) + TTL))
        response.set_cookie(COOKIE, token, max_age=TTL, httponly=True, secure=self.secure_cookie,
                            samesite="strict", path="/api")

    async def audio_user(self, request):
        if request.headers.get(HEADER) != "1" or request.headers.get("sec-fetch-site") == "cross-site":
            return None
        try:
            user = await run_in_threadpool(self.session, request)
        except (sqlite3.Error, OSError):
            request.state.history_failed = True
            return None
        return user["id"] if user is not None else None

    async def record(self, request, operation, *args):
        try:
            saved = await run_in_threadpool(operation, *args)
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

    def routes(self):
        router = APIRouter(prefix="/api/account")

        @router.get("/session")
        def current(request: Request):
            user = self.session(request)
            return dict(user) if user is not None else None

        @router.post("/register", status_code=201)
        def register(data: Registration, request: Request, response: Response):
            self.limit(request)
            try:
                salt = token_bytes(16)
                hashed = salt.hex() + ":" + password_hash(data.password.get_secret_value(), salt)
                with self.store.connect() as db:
                    cursor = db.execute("INSERT INTO users(name,email,password_hash) VALUES (?,?,?)",
                                        (data.name, data.email, hashed))
                    user_id = cursor.lastrowid
                    self.set_session(db, request, response, user_id)
            except sqlite3.IntegrityError:
                raise HTTPException(409, "Эта электронная почта уже используется.") from None
            finally:
                self.hash_slots.release()
            return {"id": user_id, "name": data.name, "email": data.email}

        @router.post("/login")
        def login(data: Credentials, request: Request, response: Response):
            self.limit(request)
            try:
                with self.store.connect() as db:
                    user = db.execute("SELECT * FROM users WHERE email = ?", (data.email,)).fetchone()
                    salt, stored = user["password_hash"].split(":") if user else ("00" * 16, "00" * 32)
                    valid = compare_digest(password_hash(data.password.get_secret_value(), bytes.fromhex(salt)), stored)
                    if not valid or user is None:
                        raise HTTPException(401, "Неверная электронная почта или пароль.")
                    self.set_session(db, request, response, user["id"])
                    return {key: user[key] for key in ("id", "name", "email")}
            finally:
                self.hash_slots.release()

        @router.post("/logout", status_code=204)
        def logout(request: Request, response: Response):
            with self.store.connect() as db:
                db.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash(request.cookies.get(COOKIE, "")),))
            response.delete_cookie(COOKIE, path="/api", secure=self.secure_cookie, httponly=True, samesite="strict")

        @router.patch("/profile")
        def profile(data: Profile, request: Request):
            user = self.require(request)
            with self.store.connect() as db:
                db.execute("UPDATE users SET name = ? WHERE id = ?", (data.name, user["id"]))
            return dict(user, name=data.name)

        @router.get("/dashboard")
        def dashboard(request: Request):
            return self.store.dashboard(self.require(request)["id"])

        @router.delete("/experiments/{experiment_id}", status_code=204)
        def delete_experiment(experiment_id: UUID, request: Request):
            if not self.store.delete_experiment(self.require(request)["id"], str(experiment_id)):
                raise HTTPException(404, "Эксперимент не найден.")

        def save_note(data, request, note_id=None):
            user = self.require(request)
            experiment_id = str(data.experiment_id) if data.experiment_id else None
            saved = self.store.save_note(user["id"], data.text, experiment_id, note_id)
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
            if not self.store.delete_note(self.require(request)["id"], str(note_id)):
                raise HTTPException(404, "Заметка не найдена.")

        return router

