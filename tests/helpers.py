import io
import os
from typing import cast
from unittest.mock import patch

import requests
from fastapi.testclient import TestClient
from PIL import Image


def registration_payload(email: str, password: str) -> dict[str, str]:
    return {"email": email, "password": password, "invite_code": os.environ["INVITE_CODE"]}


def register_and_login(client: TestClient, email: str, password: str) -> str:
    """Register a user and return their access token."""
    reg_payload = registration_payload(email, password)
    reg_response = client.post("/auth/register", json=reg_payload)
    assert reg_response.status_code == 204

    login_response = client.post("/auth/login", json=reg_payload)
    assert login_response.status_code == 200
    return cast(str, login_response.json()["tokens"]["access_token"])


def _build_valid_image_upload(filename: str, fallback_content: bytes) -> tuple[bytes, str]:
    suffix = filename.rsplit(".", 1)[-1].lower() if "." in filename else "jpg"
    format_map = {
        "jpg": ("JPEG", "image/jpeg"),
        "jpeg": ("JPEG", "image/jpeg"),
        "png": ("PNG", "image/png"),
        "webp": ("WEBP", "image/webp"),
        "gif": ("GIF", "image/gif"),
    }
    image_format, content_type = format_map.get(suffix, ("JPEG", "image/jpeg"))

    width = max(1, min(64, len(fallback_content) or 1))
    buffer = io.BytesIO()
    Image.new("RGB", (width, 1), "white").save(buffer, format=image_format)
    return buffer.getvalue(), content_type


def create_test_thumbnail_from_path(
    image_path: str,
    max_size: tuple[int, int] = (1000, 1000),
    quality: int = 70,
) -> tuple[bytes, int, int]:
    """Stand in for the native AVIF encoder in tests that exercise task orchestration."""

    del quality
    with Image.open(image_path) as image:
        image.thumbnail(max_size)
        return b"test-avif-thumbnail", image.width, image.height


def upload_photo_via_presigned(client: TestClient, gallery_id: str, content: bytes, filename: str = "photo.jpg") -> str:
    """Upload a photo using the presigned upload flow and return its ID."""
    upload_content, content_type = _build_valid_image_upload(filename, content)

    files_payload = [
        {
            "filename": filename,
            "file_size": len(upload_content),
            "content_type": content_type,
        }
    ]

    resp = client.post(f"/galleries/{gallery_id}/photos/batch-presigned", json={"files": files_payload})
    assert resp.status_code == 200
    data = resp.json()
    assert data.get("items"), "Expected presigned items in response"
    item = data["items"][0]

    presigned_url = item["presigned_data"]["url"]
    headers = item["presigned_data"]["headers"]
    upload_resp = requests.put(presigned_url, headers=headers, data=upload_content)
    assert upload_resp.status_code in {200, 204}

    from viewport.services.upload_dispatch import dispatch_accepted_uploads

    # Exercise the actual post-response handoff with eager Celery and test encoding.
    with (
        patch("viewport.api.photo.dispatch_accepted_uploads", dispatch_accepted_uploads),
        patch("viewport.background_tasks.create_thumbnail_from_path", side_effect=create_test_thumbnail_from_path),
    ):
        confirm_resp = client.post(f"/galleries/{gallery_id}/photos/batch-confirm", json={"items": [{"photo_id": item["photo_id"]}]})
    assert confirm_resp.status_code == 200
    assert confirm_resp.json()["items"][0]["success"]

    return item["photo_id"]
