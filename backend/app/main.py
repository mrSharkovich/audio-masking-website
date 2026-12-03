from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Mapping
from threading import BoundedSemaphore, Event
from time import monotonic
from ipaddress import ip_address
import sqlite3
import wave

from anyio import create_task_group, fail_after, sleep

from fastapi import FastAPI, Request
from starlette.datastructures import MutableHeaders, UploadFile
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, PrivateAttr
from fastapi.exceptions import RequestValidationError
from fastapi.exception_handlers import request_validation_exception_handler
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException

from .asr import AsrAdapter, AsrUnavailable, AsrFfmpegUnavailable, AsrTimeout, Language, MODELS, ProcessAdapter, WhisperAdapter, GigaAMAdapter
from .audio import InvalidAudio, AudioPreparationUnavailable, prepare_wav
from .config import Settings
from .masking import (EmptyUpload, MaskingCancelled, MATRICES, MODES, NOTICE,
                      UploadTooLarge, configured_masking_executor, process_upload)
from .masking_audio import prepare_masking_audio
from .process import WorkerFailed, WorkerUnavailable
from .quality import quality_router
from .account import Accounts, HEADER
from .legal import AUDIO_PATHS


def error(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse({"error": {"code": code, "message": message}}, status_code=status)


# Allow a full 25 MiB ASR upload at about 1.2 Mbit/s, independently of inference.
ASR_UPLOAD_TIMEOUT_SECONDS = 180


class BodyLimit:
    """Bound multipart data before parsing/spooling, even without Content-Length."""
    def __init__(self, app, limit: int, masking_timeout: float, quality_limit: int, quality_timeout: float, legal,
                 masking_operations):
        self.app, self.limit, self.legal = app, limit, legal
        self.masking_operations = masking_operations
        self.masking_timeout = masking_timeout
        self.quality_limit, self.quality_timeout = quality_limit, quality_timeout

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        account = scope["path"].startswith("/api/account/")
        if account:
            original_send = send

            async def send(message):
                if message["type"] == "http.response.start":
                    MutableHeaders(scope=message)["Cache-Control"] = "no-store"
                await original_send(message)

            headers = dict(scope["headers"])
            unsafe = scope["method"] not in {"GET", "HEAD", "OPTIONS"}
            if unsafe and (headers.get(HEADER.encode()) != b"1" or headers.get(b"sec-fetch-site") not in {None, b"same-origin", b"none"}):
                return await error(403, "request_forbidden", "Запрос отклонён.")(scope, receive, send)
        audio = scope["method"] == "POST" and scope["path"] in AUDIO_PATHS.values()
        if audio:
            request = Request(scope)
            if request.headers.get(HEADER) != "1" or request.headers.get("sec-fetch-site") not in {None, "same-origin", "none"}:
                return await error(403, "request_forbidden", "Запрос отклонён.")(scope, receive, send)
            try:
                accepted, user = await run_in_threadpool(self.legal.consume, request)
            except HTTPException as exc:
                return await error(exc.status_code, "audio_confirmation_required", exc.detail)(scope, receive, send)
            except (sqlite3.Error, OSError):
                return await error(503, "storage_unavailable", "Хранилище подтверждений недоступно.")(scope, receive, send)
            if not accepted:
                return await error(403, "audio_confirmation_required",
                                   "Подтвердите обработку аудио и право на материалы.")(scope, receive, send)
            request.state.audio_user = user
        if not account and not audio:
            return await self.app(scope, receive, send)
        operation = None
        if audio and scope["path"] == AUDIO_PATHS["masking"]:
            operation, started = self.masking_operations.start(request.state.audio_token)
            if not started:
                response = Response(status_code=499) if operation and operation.cancelled.is_set() else error(
                    409, "masking_operation_unavailable", "Получите новое разрешение на обработку.",
                )
                return await response(scope, receive, send)
            request.state.masking_operation = operation
        try:
            return await self.buffer_request(scope, receive, send, account, request if audio else None, operation)
        finally:
            if operation is not None:
                operation.finish()

    async def buffer_request(self, scope, receive, send, account, request, operation):
        masking = operation is not None
        quality = scope["path"] == "/api/quality/evaluate"
        timeout = (10 if account else self.quality_timeout if quality else
                   self.masking_timeout if masking else ASR_UPLOAD_TIMEOUT_SECONDS)
        limit = 64 * 1024 if account else self.quality_limit if quality else self.limit
        if masking:
            scope["audiomask.masking_deadline"] = monotonic() + self.masking_timeout
        if quality:
            scope["audiomask.quality_deadline"] = monotonic() + timeout
        body = bytearray()
        disconnected = False

        async def read_body():
            nonlocal disconnected
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    disconnected = True
                    if operation is not None:
                        operation.cancel()
                    return None
                chunk = message.get("body", b"")
                if len(body) + len(chunk) > limit:
                    return error(413, "upload_too_large", "Превышен допустимый размер запроса.")
                body.extend(chunk)
                if not message.get("more_body", False):
                    return None

        async def stop_upload(group):
            while not operation.cancelled.is_set():
                await sleep(0.025)
            group.cancel_scope.cancel()

        limit_response = None
        try:
            with fail_after(timeout):
                if masking:
                    async with create_task_group() as upload_group:
                        upload_group.start_soon(stop_upload, upload_group)
                        try:
                            limit_response = await read_body()
                        finally:
                            upload_group.cancel_scope.cancel()
                else:
                    limit_response = await read_body()
        except TimeoutError:
            if account:
                return await error(408, "request_timeout", "Истекло время ожидания запроса.")(scope, receive, send)
            if quality:
                return await error(504, "quality_timeout", "Истекло время загрузки аудио.")(scope, receive, send)
            if not masking:
                return await error(408, "upload_timeout", "Истекло время загрузки аудиофайла.")(scope, receive, send)
            limit_response = error(504, "masking_timeout", "Истекло время загрузки аудиофайла.")
        if disconnected:
            return
        if operation is not None and operation.cancelled.is_set():
            return await Response(status_code=499)(scope, receive, send)
        if limit_response is not None:
            return await limit_response(scope, receive, send)
        delivered = False

        async def replay():
            nonlocal delivered
            if delivered:
                return await receive()
            delivered = True
            return {"type": "http.request", "body": bytes(body), "more_body": False}

        if request is None:
            return await self.app(scope, replay, send)

        async def allowed():
            try:
                return await run_in_threadpool(self.legal.active, request)
            except (sqlite3.Error, OSError):
                return None

        def permission_error(permission):
            if permission is None:
                return error(503, "storage_unavailable", "Хранилище подтверждений недоступно.")
            return error(403, "audio_confirmation_required", "Разрешение на обработку аудио больше не действует.")

        permission = await allowed()
        if not permission:
            return await permission_error(permission)(scope, replay, send)
        cancelled = request.state.audio_cancelled = operation.cancelled if operation is not None else Event()
        replaced = False

        async def guard_response(message):
            nonlocal replaced
            if message["type"] == "http.response.start":
                permission = await allowed()
                if not permission:
                    replaced = True
                    await permission_error(permission)(scope, replay, send)
            if not replaced:
                await send(message)

        async def watch_permission():
            while True:
                await sleep(0.25)
                if not await allowed():
                    if operation is not None:
                        await run_in_threadpool(operation.cancel)
                    else:
                        cancelled.set()
                    return

        async with create_task_group() as group:
            group.start_soon(watch_permission)
            try:
                await self.app(scope, replay, guard_response)
            finally:
                group.cancel_scope.cancel()


class TranscriptResponse(BaseModel):
    language: Language
    model: str
    text: str
    _duration: float | None = PrivateAttr(default=None)
    _sha256: str = PrivateAttr()


class AsrPreparationCancelled(Exception):
    pass


def recognize(upload: UploadFile, language: Language, adapter: AsrAdapter, settings: Settings,
              slots: BoundedSemaphore, cancelled: Event):
    if not slots.acquire(blocking=False):
        return error(503, "asr_busy", "Локальное распознавание занято. Повторите запрос позже.")
    try:
        return recognize_file(upload, language, adapter, settings, cancelled)
    finally:
        slots.release()


def recognize_file(upload: UploadFile, language: Language, adapter: AsrAdapter, settings: Settings, cancelled: Event):
    def checkpoint():
        if cancelled.is_set():
            raise AsrPreparationCancelled()

    # No client filename is used as a filesystem path. The directory belongs only
    # to this request. Thread completion precedes deletion, also on cancellation.
    with TemporaryDirectory(prefix="audiomask-", dir=settings.temp_directory) as directory:
        path = Path(directory) / "input.wav"
        size = 0
        digest = sha256()
        with path.open("wb") as target:
            while chunk := upload.file.read(64 * 1024):
                checkpoint()
                size += len(chunk)
                if size > settings.max_file_bytes:
                    return error(413, "upload_too_large", "Превышен допустимый размер аудиофайла.")
                digest.update(chunk)
                target.write(chunk)
        if not size:
            return error(422, "empty_audio", "Аудиофайл пуст.")
        try:
            normalized = Path(directory) / "normalized.wav"
            ffmpeg = settings.ffmpeg_path
            if ffmpeg is not None and ffmpeg.is_absolute() and ffmpeg.is_file():
                prepared = prepare_masking_audio(path, normalized, settings, checkpoint)
            else:
                prepared = prepare_wav(path, normalized, settings, checkpoint=checkpoint)
        except InvalidAudio:
            return error(415, "invalid_audio", "Не удалось декодировать аудио. Проверьте формат, целостность и длительность записи.")
        except AudioPreparationUnavailable:
            return error(503, "audio_preparation_unavailable", "Подготовка аудио недоступна. Проверьте настройки FFmpeg.")
        except TimeoutError:
            return error(504, "asr_timeout", "Истекло время подготовки аудио для распознавания.")
        checkpoint()
        try:
            if isinstance(adapter, ProcessAdapter):
                text = adapter.transcribe(prepared, language, checkpoint=checkpoint)
            else:
                text = adapter.transcribe(prepared, language)
        except AsrPreparationCancelled:
            raise
        except AsrTimeout:
            return error(504, "asr_timeout", "Превышено время локального распознавания речи.")
        except AsrFfmpegUnavailable:
            return error(503, "ffmpeg_unavailable", "FFmpeg для GigaAM не настроен или недоступен. Укажите путь в конфигурации backend.")
        except AsrUnavailable:
            return error(503, "asr_unavailable", "Локальное распознавание речи пока не подключено или недоступно.")
        except Exception:
            return error(502, "asr_failed", "Не удалось выполнить локальное распознавание речи.")
        if not isinstance(text, str):
            return error(502, "asr_failed", "ASR вернул некорректный ответ.")
        result = TranscriptResponse(language=language, model=MODELS[language], text=text)
        result._sha256 = digest.hexdigest()
        with wave.open(str(prepared), "rb") as audio:
            result._duration = audio.getnframes() / audio.getframerate()
        return result


def create_app(settings: Settings | None = None, adapters: Mapping[str, AsrAdapter] | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    registry = {"gigaam-multi": GigaAMAdapter(settings.gigaam, settings), "whisper": WhisperAdapter(settings.whisper, settings)}
    slots = BoundedSemaphore(settings.max_concurrent_asr)
    if adapters is not None:
        registry.update(adapters)
    app = FastAPI(title="AudioMask local ASR", debug=False)
    quality_file_limit = max(settings.max_file_bytes, 44 + 32000 * settings.max_duration_seconds)
    accounts = Accounts(settings.account_database, settings.account_secure_cookie, settings.temp_directory)
    app.add_middleware(BodyLimit, limit=settings.max_file_bytes + 64 * 1024,
                       masking_timeout=settings.masking_timeout_seconds,
                       quality_limit=settings.max_file_bytes + 2 * quality_file_limit + 64 * 1024,
                       quality_timeout=settings.quality_timeout_seconds, legal=accounts.legal,
                        masking_operations=accounts.masking_operations)
    app.include_router(accounts.router)
    app.include_router(quality_router(settings, quality_file_limit, accounts))

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, exc: RequestValidationError):
        if request.url.path.startswith("/api/account/"):
            return error(422, "invalid_input", "Проверьте введённые данные. Новый пароль должен содержать от 12 символов.")
        return await request_validation_exception_handler(request, exc)

    @app.exception_handler(sqlite3.Error)
    @app.exception_handler(OSError)
    async def storage_error(request: Request, exc: Exception):
        if not request.url.path.startswith("/api/account/"):
            raise exc
        return error(503, "storage_unavailable", "Хранилище личного кабинета недоступно.")

    masking_executor = configured_masking_executor(settings)
    masking_slot = BoundedSemaphore(1)

    def masking_available(request: Request) -> bool:
        if masking_executor is None:
            return False
        if not masking_executor.test_mode:
            return True
        if request.client is None:
            return False
        try:
            return ip_address(request.client.host).is_loopback
        except ValueError:
            return False

    @app.get("/api/masking/status")
    def masking_status(request: Request):
        available = masking_available(request)
        test_mode = available and masking_executor is not None and masking_executor.test_mode
        return JSONResponse({"available": available, "test_mode": test_mode, "notice": NOTICE if test_mode else None},
                            headers={"Cache-Control": "no-store"})

    @app.post("/api/masking/process")
    async def masking_process(request: Request):
        if masking_executor is None or not masking_available(request):
            return error(503, "masking_unavailable", "Маскирование недоступно.")
        if not masking_slot.acquire(blocking=False):
            return error(503, "masking_busy", "Обработка занята. Повторите запрос позже.")
        operation = request.state.masking_operation
        deadline = request.scope["audiomask.masking_deadline"]

        def checkpoint():
            operation.checkpoint()
            if monotonic() >= deadline:
                raise TimeoutError()

        async def watch_disconnect():
            while (await request.receive())["type"] != "http.disconnect":
                pass
            await run_in_threadpool(operation.cancel)

        async def process_and_save(upload, mode, matrix):
            user = await accounts.audio_user(request)
            try:
                checkpoint()
                result = await run_in_threadpool(process_upload, upload.file, mode, matrix,
                                                 masking_executor, settings, checkpoint)
                checkpoint()
                duration = result.pop("duration")
                hashes = result.pop("_hashes")
                if user is not None:
                    experiment = await accounts.record(
                        request, accounts.store.experiment, user, upload.filename, duration,
                        "test" if result["test_mode"] else "completed", mode, matrix,
                        result["applied_matrix"], hashes, finalize=operation.finalize,
                    )
                    if experiment is False:
                        await run_in_threadpool(operation.cancel)
                    if experiment:
                        result["experiment_id"] = experiment
                    else:
                        operation.finalize()
                else:
                    operation.finalize()
            except MaskingCancelled:
                raise
            except TimeoutError:
                response = error(504, "masking_timeout", "Истекло время обработки.")
            except WorkerUnavailable:
                response = error(503, "masking_unavailable", "Исполнитель маскирования недоступен.")
            except WorkerFailed:
                response = error(502, "masking_failed", "Исполнитель маскирования не вернул корректный результат.")
            except UploadTooLarge:
                response = error(413, "upload_too_large", "Превышен допустимый размер аудиофайла.")
            except EmptyUpload:
                response = error(422, "empty_audio", "Аудиофайл пуст.")
            except InvalidAudio:
                response = error(415, "invalid_audio", "Не удалось декодировать аудио. Проверьте формат, целостность и длительность записи.")
            except AudioPreparationUnavailable:
                response = error(503, "audio_preparation_unavailable", "Преобразование аудио недоступно. Для этого файла нужен настроенный FFmpeg.")
            except Exception:
                response = error(500, "masking_failed", "Не удалось выполнить обработку.")
            else:
                return JSONResponse(result, headers=accounts.audio_headers(request))

            def finalize_failure(commit=None):
                operation.finalize(commit, status="finished")

            if user is not None:
                saved = await accounts.record(request, accounts.store.experiment, user, upload.filename,
                                              None, "failed", mode, matrix, finalize=finalize_failure)
                if saved is False:
                    await run_in_threadpool(operation.cancel)
                if not saved:
                    finalize_failure()
            else:
                finalize_failure()
            return response

        try:
            operation.checkpoint()
            async with request.form(max_files=1, max_fields=2, max_part_size=1024) as form:
                upload = form.get("file")
                mode, matrix = form.get("mode", "two-sided"), form.get("matrix", "64")
                if (not isinstance(upload, UploadFile) or set(form) - {"file", "mode", "matrix"}
                        or len(form.multi_items()) != len(form) or mode not in MODES
                        or matrix not in tuple(map(str, MATRICES))):
                    return error(422, "invalid_form", "Передайте один аудиофайл, допустимый режим и размер матрицы.")
                async with create_task_group() as group:
                    group.start_soon(watch_disconnect)
                    try:
                        response = await process_and_save(upload, mode, int(matrix))
                    except MaskingCancelled:
                        response = Response(status_code=499)
                    finally:
                        group.cancel_scope.cancel()
                return response
        except MaskingCancelled:
            return Response(status_code=499)
        except HTTPException:
            return error(422, "invalid_form", "Некорректный multipart-запрос.")
        except Exception:
            return error(500, "masking_failed", "Не удалось выполнить обработку.")
        finally:
            masking_slot.release()

    @app.get("/api/health")
    def health():
        # Liveness only: this does not claim that model inference is ready.
        return {"status": "ok"}

    @app.post("/api/asr/transcribe", response_model=TranscriptResponse,
              openapi_extra={"requestBody": {"required": True, "content": {"multipart/form-data": {"schema": {
                  "type": "object", "required": ["file", "language"], "additionalProperties": False,
                  "properties": {"file": {"type": "string", "format": "binary"},
                                 "language": {"type": "string", "enum": ["ru", "en"]}}
              }}}}},
              responses={408: {"description": "Upload timeout"}, 413: {"description": "Upload too large"}, 415: {"description": "Unsupported audio"},
                         422: {"description": "Invalid form"}, 503: {"description": "ASR unavailable"},
                         502: {"description": "ASR failed"}, 504: {"description": "ASR timeout"},
                         500: {"description": "Internal error"}})
    async def transcribe(request: Request):
        try:
            async with request.form(max_files=1, max_fields=2, max_part_size=1024) as form:
                if set(form) != {"file", "language"} or len(form.multi_items()) != 2:
                    return error(422, "invalid_form", "Передайте только один файл file и язык language: ru или en.")
                upload, language = form["file"], form["language"]
                if not isinstance(upload, UploadFile):
                    return error(422, "invalid_form", "Поле file должно содержать аудиофайл.")
                if language not in ("ru", "en"):
                    return error(422, "invalid_language", "Допустимые языки: ru и en.")
                user = await accounts.audio_user(request)
                cancelled = request.state.audio_cancelled

                async def watch_disconnect():
                    while (await request.receive())["type"] != "http.disconnect":
                        pass
                    cancelled.set()

                async with create_task_group() as task_group:
                    task_group.start_soon(watch_disconnect)
                    try:
                        result = await run_in_threadpool(recognize, upload, language, registry[MODELS[language]],
                                                         settings, slots, cancelled)
                    except AsrPreparationCancelled:
                        return Response(status_code=499)
                    finally:
                        task_group.cancel_scope.cancel()
                if isinstance(result, TranscriptResponse):
                    if cancelled.is_set():
                        return Response(status_code=499)
                    experiment = accounts.experiment_id(request)
                    recording = request.headers.get("x-audiomask-recording", "original")
                    standalone = "x-audiomask-experiment" not in request.headers and recording == "original"
                    if user is not None and recording in {"original", "masked", "demasked"} and (experiment or standalone):
                        await accounts.record(request, accounts.store.transcript, user, experiment, upload.filename,
                                              result._duration, recording, result, result._sha256,
                                              request.state.transcript_generation)
                    elif user is not None and "x-audiomask-experiment" in request.headers:
                        request.state.history_failed = True
                    return JSONResponse(result.model_dump(), headers=accounts.audio_headers(request))
                return result
        except HTTPException:
            return error(422, "invalid_form", "Некорректный multipart-запрос.")
        except Exception:
            return error(500, "internal_error", "Не удалось обработать запрос локального ASR.")

    return app


app = create_app()







