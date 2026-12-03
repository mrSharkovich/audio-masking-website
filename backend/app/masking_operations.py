"""Track masking cancellation in the local backend process."""

from threading import Event, Lock
from time import monotonic

from .masking import MaskingCancelled


class MaskingOperation:
    def __init__(self, owner, expires):
        self.owner = owner
        self.expires = expires
        self.cancelled = Event()
        self.done = Event()
        self.started = False
        self.status = "ready"
        self.lock = Lock()

    def start(self):
        with self.lock:
            if self.status == "ready":
                self.started = True
                self.status = "running"
                return True
            return False

    def cancel(self):
        with self.lock:
            if self.status in {"ready", "running"}:
                self.status = "cancelled"
                self.cancelled.set()
                if not self.started:
                    self.done.set()
            return self.status

    def finalize(self, commit=None, *, status="completed"):
        with self.lock:
            self.checkpoint()
            if commit is not None:
                commit()
            self.status = status

    def checkpoint(self):
        if self.cancelled.is_set():
            raise MaskingCancelled()

    def finish(self):
        with self.lock:
            if self.status == "running":
                self.status = "finished"
            if self.started:
                self.expires = monotonic() + 300
            self.done.set()


class MaskingOperations:
    def __init__(self, ttl, limit=512):
        self.ttl = ttl
        self.limit = limit
        self.operations = {}
        self.lock = Lock()

    def prune(self):
        now = monotonic()
        for token, operation in list(self.operations.items()):
            if (not operation.started or operation.done.is_set()) and operation.expires <= now:
                del self.operations[token]

    def register(self, token, owner):
        with self.lock:
            self.prune()
            if token in self.operations or len(self.operations) >= self.limit:
                return False
            self.operations[token] = MaskingOperation(owner, monotonic() + self.ttl)
            return True

    def start(self, token):
        with self.lock:
            self.prune()
            operation = self.operations.get(token)
            return operation, operation is not None and operation.start()

    def find(self, token, owner):
        with self.lock:
            self.prune()
            operation = self.operations.get(token)
            return operation if operation is not None and operation.owner == owner else None
