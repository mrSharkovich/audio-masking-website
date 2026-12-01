from dataclasses import dataclass, field
import os
import math
from pathlib import Path


@dataclass(frozen=True)
class ModelRuntime:
    # Trusted server configuration, never supplied by an HTTP client.
    python: Path | None = None
    weights: Path | None = None


REPOSITORY = Path(__file__).resolve().parents[2]


def env_flag(name: str, default: str = "0") -> bool:
    value = os.environ.get(name, default)
    if value not in {"0", "1"}:
        raise ValueError(f"{name} must be 0 or 1")
    return value == "1"


def configured_storage(mode: str):
    work = os.environ.get("AUDIOMASK_ACCOUNT_DATABASE")
    demo = os.environ.get("AUDIOMASK_TEST_DATABASE")
    temp = os.environ.get("AUDIOMASK_TEMP_DIRECTORY")
    work_path = Path(work) if work else None
    demo_path = Path(demo) if demo else None
    if work_path is not None and (not work_path.is_absolute() or work_path.resolve().is_relative_to(REPOSITORY)):
        raise ValueError("AUDIOMASK_ACCOUNT_DATABASE must be absolute and outside the repository")
    if demo_path is not None and (not demo_path.is_absolute() or mode != "development"):
        raise ValueError("AUDIOMASK_TEST_DATABASE requires an absolute path and development mode")
    if work_path and demo_path and work_path.resolve() == demo_path.resolve():
        raise ValueError("Working and test databases must be distinct")
    database = demo_path or work_path
    temporary = Path(temp) if temp else None
    if temporary is not None and (not temporary.is_absolute() or not temporary.is_dir()):
        raise ValueError("AUDIOMASK_TEMP_DIRECTORY must be an existing absolute directory")
    if database is not None and temporary is None:
        raise ValueError("Configured database requires a dedicated AUDIOMASK_TEMP_DIRECTORY")
    if temporary is not None and database is not None and database.resolve().is_relative_to(temporary.resolve()):
        raise ValueError("Account database must be outside the audio temporary directory")
    if database is not None and database.is_dir():
        raise ValueError("Account database path must reference a file")
    return database, temporary


def runtime_from_env(prefix: str) -> ModelRuntime:
    def path(suffix: str) -> Path | None:
        value = os.environ.get(f"AUDIOMASK_{prefix}_{suffix}")
        return Path(value) if value else None
    return ModelRuntime(path("PYTHON"), path("WEIGHTS"))


@dataclass(frozen=True)
class Settings:
    max_file_bytes: int = 25 * 1024 * 1024
    max_duration_seconds: int = 300
    temp_directory: Path | None = None
    gigaam: ModelRuntime = field(default_factory=ModelRuntime)
    whisper: ModelRuntime = field(default_factory=ModelRuntime)
    ffmpeg_path: Path | None = None
    worker_timeout_seconds: float = 120
    max_concurrent_asr: int = 1
    max_worker_output_bytes: int = 256 * 1024
    cpu_threads: int = 4
    masking_stub: bool = False
    masking_timeout_seconds: float = 30
    masking_runner_python: Path | None = None
    masking_runner_script: Path | None = None
    quality_python: Path | None = None
    quality_timeout_seconds: float = 30
    account_database: Path | None = None
    account_secure_cookie: bool = False

    def __post_init__(self) -> None:
        if self.max_file_bytes <= 0 or self.max_duration_seconds <= 0:
            raise ValueError("Upload limits must be positive")
        if not math.isfinite(self.masking_timeout_seconds) or self.masking_timeout_seconds <= 0:
            raise ValueError("Masking timeout must be positive and finite")
        if not math.isfinite(self.quality_timeout_seconds) or self.quality_timeout_seconds <= 0:
            raise ValueError("Quality timeout must be positive and finite")
        if (not math.isfinite(self.worker_timeout_seconds) or self.worker_timeout_seconds <= 0
                or self.max_concurrent_asr <= 0 or self.max_worker_output_bytes <= 0 or self.cpu_threads <= 0):
            raise ValueError("Worker limits must be positive and finite")

    @classmethod
    def from_env(cls) -> "Settings":
        mode = os.environ.get("AUDIOMASK_ENV", "") or ""
        if mode not in {"", "development", "production"}:
            raise ValueError("AUDIOMASK_ENV must be development or production")
        database, temp = configured_storage(mode)
        secure = env_flag("AUDIOMASK_ACCOUNT_SECURE_COOKIE", "1" if mode == "production" else "0")
        stub = env_flag("AUDIOMASK_MASKING_STUB")
        if mode == "production" and (database is None or not secure or stub):
            raise ValueError("Production requires external SQLite, Secure cookies and live-mode configuration")
        ffmpeg = os.environ.get("AUDIOMASK_FFMPEG_PATH")
        runner_python = os.environ.get("AUDIOMASK_MASKING_RUNNER_PYTHON")
        runner_script = os.environ.get("AUDIOMASK_MASKING_RUNNER_SCRIPT")
        quality_python = os.environ.get("AUDIOMASK_QUALITY_PYTHON")
        return cls(
            max_file_bytes=int(os.environ.get("AUDIOMASK_MAX_FILE_BYTES", 25 * 1024 * 1024)),
            max_duration_seconds=int(os.environ.get("AUDIOMASK_MAX_DURATION_SECONDS", 300)),
            temp_directory=temp,
            gigaam=runtime_from_env("GIGAAM"),
            whisper=runtime_from_env("WHISPER"),
            ffmpeg_path=Path(ffmpeg) if ffmpeg else None,
            worker_timeout_seconds=float(os.environ.get("AUDIOMASK_WORKER_TIMEOUT_SECONDS", 120)),
            max_concurrent_asr=int(os.environ.get("AUDIOMASK_MAX_CONCURRENT_ASR", 1)),
            max_worker_output_bytes=int(os.environ.get("AUDIOMASK_MAX_WORKER_OUTPUT_BYTES", 256 * 1024)),
            cpu_threads=int(os.environ.get("AUDIOMASK_CPU_THREADS", 4)),
            masking_stub=mode == "development" and stub,
            masking_timeout_seconds=float(os.environ.get("AUDIOMASK_MASKING_TIMEOUT_SECONDS", 30)),
            masking_runner_python=Path(runner_python) if runner_python else None,
            masking_runner_script=Path(runner_script) if runner_script else None,
            account_database=database,
            account_secure_cookie=secure,
            quality_python=Path(quality_python) if quality_python else None,
            quality_timeout_seconds=float(os.environ.get("AUDIOMASK_QUALITY_TIMEOUT_SECONDS", 30)),
        )

