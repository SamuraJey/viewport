"""Keep worker metrics best-effort, including during prometheus_client's post-fork reset."""

import logging
import mmap
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

from prometheus_client import values
from prometheus_client.mmap_dict import MmapedDict

logger = logging.getLogger(__name__)


class _WorkerShard(MmapedDict):
    # The client uses sparse truncate + mmap. On a full tmpfs a first write to
    # an unallocated page raises SIGBUS, not a catchable Python exception.
    def __init__(self, filename: str) -> None:
        self._available = False
        try:
            path = Path(filename)
            if path.exists():
                with path.open("r+b") as existing:
                    os.posix_fallocate(existing.fileno(), 0, mmap.PAGESIZE)
            else:
                # Don't publish an empty .db to concurrent scrapes if allocation fails.
                with NamedTemporaryFile(dir=path.parent) as tmp:
                    os.posix_fallocate(tmp.fileno(), 0, mmap.PAGESIZE)
                    os.link(tmp.name, path)
            super().__init__(filename)
            self._available = True
        except OSError:
            logger.warning("Cannot open worker metrics shard %s", filename, exc_info=True)

    def _init_value(self, key: str) -> None:
        # Reserve the complete record before the client extends or writes its map:
        # length (4), UTF-8 key, up to 8 bytes padding and two doubles (16).
        os.posix_fallocate(self._f.fileno(), self._used, len(key.encode()) + 28)
        super()._init_value(key)

    def read_value(self, key: str) -> tuple[float, float]:
        if self._available:
            try:
                value, timestamp = super().read_value(key)
                return value, timestamp
            except OSError:
                self._disable()
        return 0.0, 0.0

    def write_value(self, key: str, value: float, timestamp: float) -> None:
        if self._available:
            try:
                super().write_value(key, value, timestamp)
            except OSError:
                self._disable()

    def _disable(self) -> None:
        logger.warning("Cannot update worker metrics shard %s", self._fname, exc_info=True)
        self.close()

    def close(self) -> None:
        if self._available:
            self._available = False
            try:
                super().close()
            except OSError:
                logger.warning("Cannot close worker metrics shard %s", self._fname, exc_info=True)


def install() -> None:
    # MultiProcessValue looks up its writer here for every PID. Leave the scrape
    # reader alone, and contain errors before they can interrupt a fork's reset.
    values.MmapedDict = _WorkerShard  # type: ignore[misc, assignment]
