import re
from pathlib import Path

_VIDEO_EXTENSIONS = {"mp4", "mov", "m4v", "webm", "mkv", "avi", "mpeg", "mpg", "3gp"}


def video_extension(filename: str) -> str | None:
    """Return a recognized lowercase video extension without the leading dot."""
    if "." not in filename:
        return None
    extension = filename.rsplit(".", 1)[-1].lower()
    return extension if extension in _VIDEO_EXTENSIONS else None


def sanitize_filename(filename: str) -> str:
    """Sanitize filename while preserving readability and Cyrillic characters.

    Removes path separators and null bytes,
    keeps alphanumeric (Latin + Cyrillic), spaces, dots, dashes, underscores, and parentheses.
    """
    if not filename:
        return "file"

    filename = filename.replace("\\", "").replace("/", "").replace("\0", "")
    filename = re.sub(r"[^a-zA-Z0-9._\-() а-яА-ЯёЁ]", "", filename)
    filename = filename.strip(" .-")

    if not filename:
        filename = "file"

    return filename


def split_name_and_ext(filename: str) -> tuple[str, str]:
    path = Path(filename)
    suffix = path.suffix if path.suffix else ""
    stem = path.stem if path.stem else "file"
    return stem, suffix


def build_content_disposition(filename: str, disposition_type: str = "inline") -> str:
    safe_filename = filename.replace("\\", "\\\\").replace('"', '\\"')
    return f'{disposition_type}; filename="{safe_filename}"'


def resolve_photo_filename(photo: object) -> str:
    """Resolve the user-facing filename for a photo-like object."""
    display_name = getattr(photo, "display_name", None)
    if isinstance(display_name, str) and display_name:
        return display_name

    object_key = str(getattr(photo, "object_key", ""))
    if "/" in object_key:
        return object_key.split("/", 1)[1]
    return object_key or "file"


def truncate_utf8(value: str, max_bytes: int) -> str:
    if max_bytes <= 0:
        return ""

    encoded = value.encode("utf-8")
    if len(encoded) <= max_bytes:
        return value

    return encoded[:max_bytes].decode("utf-8", errors="ignore")


def truncate_preserving_extension(filename: str, max_bytes: int = 255) -> str:
    if len(filename.encode("utf-8")) <= max_bytes:
        return filename

    stem, suffix = split_name_and_ext(filename)
    suffix_bytes = len(suffix.encode("utf-8"))

    if suffix_bytes >= max_bytes:
        return truncate_utf8(stem, max_bytes)

    stem_max_bytes = max_bytes - suffix_bytes
    truncated_stem = truncate_utf8(stem, stem_max_bytes).rstrip(" .")
    if not truncated_stem:
        truncated_stem = "file"
    return f"{truncated_stem}{suffix}"
