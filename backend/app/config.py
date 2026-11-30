from dataclasses import dataclass, field
import os
import math
from pathlib import Path


@dataclass(frozen=True)
class ModelRuntime:
    # Trusted server configuration, never supplied by an HTTP client.
    python: Path | None = None
    weights: Path | None = None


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
    account_database: Path = Path("storage/accounts.sqlite3")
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
        temp = os.environ.get("AUDIOMASK_TEMP_DIRECTORY")
        ffmpeg = os.environ.get("AUDIOMASK_FFMPEG_PATH")
        runner_python = os.environ.get("AUDIOMASK_MASKING_RUNNER_PYTHON")
        runner_script = os.environ.get("AUDIOMASK_MASKING_RUNNER_SCRIPT")
        quality_python = os.environ.get("AUDIOMASK_QUALITY_PYTHON")
        return cls(
            max_file_bytes=int(os.environ.get("AUDIOMASK_MAX_FILE_BYTES", 25 * 1024 * 1024)),
            max_duration_seconds=int(os.environ.get("AUDIOMASK_MAX_DURATION_SECONDS", 300)),
            temp_directory=Path(temp) if temp else None,
            gigaam=runtime_from_env("GIGAAM"),
            whisper=runtime_from_env("WHISPER"),
            ffmpeg_path=Path(ffmpeg) if ffmpeg else None,
            worker_timeout_seconds=float(os.environ.get("AUDIOMASK_WORKER_TIMEOUT_SECONDS", 120)),
            max_concurrent_asr=int(os.environ.get("AUDIOMASK_MAX_CONCURRENT_ASR", 1)),
            max_worker_output_bytes=int(os.environ.get("AUDIOMASK_MAX_WORKER_OUTPUT_BYTES", 256 * 1024)),
            cpu_threads=int(os.environ.get("AUDIOMASK_CPU_THREADS", 4)),
            masking_stub=(os.environ.get("AUDIOMASK_ENV") == "development"
                          and os.environ.get("AUDIOMASK_MASKING_STUB") == "1"),
            masking_timeout_seconds=float(os.environ.get("AUDIOMASK_MASKING_TIMEOUT_SECONDS", 30)),
            masking_runner_python=Path(runner_python) if runner_python else None,
            masking_runner_script=Path(runner_script) if runner_script else None,
            account_database=Path(os.environ.get("AUDIOMASK_ACCOUNT_DATABASE", "storage/accounts.sqlite3")),
            account_secure_cookie=os.environ.get("AUDIOMASK_ACCOUNT_SECURE_COOKIE", "0") == "1",
            quality_python=Path(quality_python) if quality_python else None,
            quality_timeout_seconds=float(os.environ.get("AUDIOMASK_QUALITY_TIMEOUT_SECONDS", 30)),
        )
