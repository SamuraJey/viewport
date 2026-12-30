import re
import unicodedata
from pathlib import Path
from urllib.parse import quote

from viewport.filename_utils import split_name_and_ext, truncate_preserving_extension, truncate_utf8

_ALLOWED_MEDIA_EXTENSIONS = {".jpg", ".jpeg", ".png", ".mp4", ".mov", ".webm"}
_WINDOWS_RESERVED_NAMES = {
    "con",
    "prn",
    "aux",
    "nul",
    "com1",
    "com2",
    "com3",
    "com4",
    "com5",
    "com6",
    "com7",
    "com8",
    "com9",
    "lpt1",
    "lpt2",
    "lpt3",
    "lpt4",
    "lpt5",
    "lpt6",
    "lpt7",
    "lpt8",
    "lpt9",
}
_SEPARATOR_LIKE_CHARS = {"/", "\\", "\u2215", "\u2044"}
_FORBIDDEN_ZIP_CHARS_RE = re.compile(r'[<>:"|?*\x00-\x1F]')
_WHITESPACE_RE = re.compile(r"\s+")
_WINDOWS_DRIVE_PREFIX_RE = re.compile(r"^[A-Za-z]:")
_MAX_ZIP_ENTRY_NAME_BYTES = 255
_EXTENSION_ONLY_TOKENS = {ext.lstrip(".") for ext in _ALLOWED_MEDIA_EXTENSIONS}


def sanitize_zip_entry_name(filename: str, fallback: str) -> str:
    normalized = unicodedata.normalize("NFKC", filename or "")
    cleaned = "".join(ch for ch in normalized if unicodedata.category(ch)[0] != "C").strip()
    if not cleaned:
        return fallback

    if any(separator in cleaned for separator in _SEPARATOR_LIKE_CHARS):
        return fallback

    if _WINDOWS_DRIVE_PREFIX_RE.match(cleaned):
        return fallback

    sanitized = _FORBIDDEN_ZIP_CHARS_RE.sub("_", cleaned)
    sanitized = _WHITESPACE_RE.sub(" ", sanitized).strip(" .")

    if not sanitized or sanitized in {".", ".."}:
        return fallback

    if "." not in sanitized and sanitized.casefold() in _EXTENSION_ONLY_TOKENS:
        return fallback

    stem, _ = split_name_and_ext(sanitized)
    if stem.casefold() in _WINDOWS_RESERVED_NAMES:
        return fallback

    sanitized = truncate_preserving_extension(sanitized, max_bytes=_MAX_ZIP_ENTRY_NAME_BYTES)
    if not sanitized or sanitized in {".", ".."}:
        return fallback

    return sanitized


def build_zip_fallback_name(filename: str, object_key: str, fallback_stem: str) -> str:
    normalized = unicodedata.normalize("NFKC", filename or "")
    leaf = normalized.replace("\\", "/").rsplit("/", 1)[-1]
    extension = Path(leaf).suffix.lower()
    if extension in _ALLOWED_MEDIA_EXTENSIONS:
        return f"{fallback_stem}{extension}"

    object_key_extension = Path(object_key).suffix.lower()
    if object_key_extension in _ALLOWED_MEDIA_EXTENSIONS:
        return f"{fallback_stem}{object_key_extension}"

    return f"{fallback_stem}.jpg"


class ZipEntryNameAllocator:
    """Assign collision-free archive names in insertion order."""

    def __init__(self) -> None:
        self._used_names: set[str] = set()
        self._next_suffixes: dict[str, int] = {}

    def make_unique(self, filename: str) -> str:
        candidate_key = filename.casefold()
        if candidate_key not in self._used_names:
            self._used_names.add(candidate_key)
            return filename

        # Exact spelling keeps suffix cursors independent for casefold aliases.
        stem, suffix = split_name_and_ext(filename)
        counter = self._next_suffixes.get(filename, 1)
        suffix_bytes = len(suffix.encode("utf-8"))
        while True:
            suffix_part = f" ({counter})"
            stem_budget = _MAX_ZIP_ENTRY_NAME_BYTES - suffix_bytes - len(suffix_part)
            if stem_budget >= 0:
                if len(stem.encode("utf-8")) <= stem_budget:
                    candidate_stem = stem
                else:
                    candidate_stem = truncate_utf8(stem, stem_budget).rstrip(" .")
                candidate = f"{candidate_stem}{suffix_part}{suffix}"
            else:
                candidate = truncate_utf8(f"file{suffix_part}{suffix}", _MAX_ZIP_ENTRY_NAME_BYTES)
            candidate_key = candidate.casefold()
            counter += 1
            if candidate_key not in self._used_names:
                self._used_names.add(candidate_key)
                self._next_suffixes[filename] = counter
                return candidate


def make_content_disposition_header(filename: str) -> str:
    """Build a Content-Disposition header value safe for HTTP header encoding.

    HTTP headers are latin-1 encoded by Starlette. Non-ASCII characters cause
    UnicodeEncodeError. This function uses RFC 5987 encoding (filename*=UTF-8'')
    for non-ASCII filenames with an ASCII-safe fallback.
    """
    try:
        filename.encode("ascii")
        return f'attachment; filename="{filename}"'
    except UnicodeEncodeError:
        safe = unicodedata.normalize("NFKD", filename).encode("ascii", "ignore").decode("ascii").strip()
        if not safe or safe in {".", ".."}:
            safe = "download"
        elif safe.startswith("."):
            # e.g. ".zip" when original was "フォト.zip"
            safe = "download"
        encoded = quote(filename, safe="")
        return f"attachment; filename=\"{safe}\"; filename*=UTF-8''{encoded}"
