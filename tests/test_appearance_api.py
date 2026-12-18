from datetime import date
from unittest.mock import AsyncMock, patch
from uuid import UUID

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker

from tests.helpers import register_and_login
from viewport.models.gallery import Gallery, Photo, PhotoUploadStatus
from viewport.models.project import Project
from viewport.models.sharelink import ShareLink
from viewport.repositories.project_repository import ProjectRepository
from viewport.schemas.appearance import AppearanceApplyRequest

STYLE = {"cover_display_option": "minimalist", "public_photo_spacing": "large", "public_color_scheme": "dark", "title_font": "pt_serif", "title_position": "bottom_left"}


def test_templates_and_permissions(authenticated_client):
    client = authenticated_client
    url = "/appearance-templates"
    for name, style in [("  ", STYLE), ("x" * 65, STYLE), ("A", {**STYLE, "cover_photo_id": None}), ("A", {**STYLE, "title_font": "bad"}), ("A", {**STYLE, "title_position": "bad"})]:
        assert client.post(url, json={"name": name, "style": style}).status_code == 422
    data = {"name": "  Album  ", "style": STYLE}
    response = client.post(url, json=data)
    assert response.status_code == 201
    template = response.json()
    assert template == {"id": template["id"], "name": "Album", "style": STYLE}
    assert client.post(url, json={**data, "name": "Album"}).status_code == 409
    client.post(url, json={**data, "name": "A"})
    assert [item["name"] for item in client.get(url).json()] == ["A", "Album"]
    token = register_and_login(client, "other@example.org", "password123")
    headers = {"Authorization": f"Bearer {token}"}
    assert client.get(url, headers=headers).json() == []
    item_url = f"{url}/{template['id']}"
    assert client.delete(item_url, headers=headers).status_code == 404
    assert client.delete(item_url).status_code == 204
    assert client.delete(item_url).status_code == 404


@pytest.mark.asyncio
async def test_apply_project_style(authenticated_client, db_session):
    client = authenticated_client
    project = client.post("/projects", json={"name": "Book"}).json()
    base = f"/projects/{project['id']}"
    apply_url = f"{base}/appearance/apply"
    assert client.post(apply_url).status_code == 422
    assert client.patch(base, json=STYLE).status_code == 200
    assert client.patch(base, json={"title_font": None}).json()["title_font"] == STYLE["title_font"]
    assert client.post(apply_url, json={"style": STYLE, "gallery_ids": []}).json() == {"applied_count": 0}
    owner = UUID(project["owner_id"])
    pid = UUID(project["id"])
    galleries = [
        Gallery(owner_id=owner, project_id=pid, name=str(i), project_visibility=visibility, is_deleted=i == 2, cover_focal_x=i, cover_focal_y=90 - i)
        for i, visibility in enumerate(("listed", "direct_only", "listed"))
    ]
    db_session.add_all(galleries)
    await db_session.flush()
    photos = [Photo(gallery_id=g.id, object_key=g.name, thumbnail_object_key="thumb", file_size=1, status=PhotoUploadStatus.SUCCESSFUL) for g in galleries]
    db_session.add_all(photos)
    await db_session.flush()
    for gallery, photo in zip(galleries, photos, strict=True):
        gallery.cover_photo_id = photo.id
    await db_session.commit()
    confirmation = {"style": STYLE, "gallery_ids": [str(g.id) for g in reversed(galleries[:2])]}
    token = register_and_login(client, "other@example.org", "password123")
    headers = {"Authorization": f"Bearer {token}"}
    assert client.post(apply_url, json=confirmation, headers=headers).status_code == 404
    assert client.post(apply_url, json=confirmation).json() == {"applied_count": 2}
    for i, gallery in enumerate(galleries):
        await db_session.refresh(gallery)
        assert (gallery.cover_photo_id, gallery.cover_focal_x, gallery.cover_focal_y) == (photos[i].id, i, 90 - i)
        assert gallery.project_visibility == ("direct_only" if i == 1 else "listed")
        if i == 2:
            assert gallery.title_font == "pt_sans"
        else:
            assert {k: getattr(gallery, k) for k in STYLE} == STYLE
    assert client.patch(base, json={"title_font": "oswald"}).status_code == 200
    assert client.post(apply_url, json=confirmation).status_code == 409

    confirmation["style"] = {**STYLE, "title_font": "oswald"}
    with patch.object(db_session, "commit", AsyncMock(side_effect=RuntimeError("write failed"))), pytest.raises(RuntimeError):
        await ProjectRepository(db_session).apply_appearance_to_galleries(pid, owner, AppearanceApplyRequest.model_validate(confirmation))
    assert not db_session.in_transaction()
    fonts = select(Gallery.title_font).where(Gallery.project_id == pid, Gallery.is_deleted.is_(False))
    assert (await db_session.scalars(fonts)).all() == ["pt_serif", "pt_serif"]
    assert (await db_session.scalar(select(Project.title_font).where(Project.id == pid))) == "oswald"
    assert client.post(apply_url, json=confirmation).json() == {"applied_count": 2}
    assert (await db_session.scalars(fonts)).all() == ["oswald", "oswald"]


@pytest.mark.asyncio
async def test_apply_rejects_replaced_gallery_at_same_count(authenticated_client, db_session):
    client = authenticated_client
    project = client.post("/projects", json={"name": "Book"}).json()
    base = f"/projects/{project['id']}"
    apply_url = f"{base}/appearance/apply"
    assert client.patch(base, json=STYLE).status_code == 200
    owner_id, project_id = UUID(project["owner_id"]), UUID(project["id"])
    original = Gallery(owner_id=owner_id, project_id=project_id, name="Original")
    retained = Gallery(owner_id=owner_id, project_id=project_id, name="Retained")
    db_session.add_all([original, retained])
    await db_session.commit()
    retained_id = str(retained.id)
    confirmation = {"style": STYLE, "gallery_ids": [str(original.id), retained_id]}

    original.is_deleted = True
    replacement = Gallery(owner_id=owner_id, project_id=project_id, name="Replacement")
    db_session.add(replacement)
    await db_session.flush()
    replacement_id = str(replacement.id)
    await db_session.commit()
    assert client.post(apply_url, json=confirmation).status_code == 409
    fonts = select(Gallery.title_font).where(Gallery.project_id == project_id)
    assert (await db_session.scalars(fonts)).all() == ["pt_sans", "pt_sans", "pt_sans"]

    confirmation["gallery_ids"] = [retained_id, replacement_id]
    assert client.post(apply_url, json=confirmation).json() == {"applied_count": 2}
    assert sorted((await db_session.scalars(fonts)).all()) == ["pt_sans", "pt_serif", "pt_serif"]


@pytest.mark.asyncio
async def test_apply_can_retry_after_a_gallery_write_releases_its_lock(authenticated_client, db_session, async_engine):
    client = authenticated_client
    project = client.post("/projects", json={"name": "Book"}).json()
    base = f"/projects/{project['id']}"
    apply_url = f"{base}/appearance/apply"
    assert client.patch(base, json=STYLE).status_code == 200
    gallery = Gallery(owner_id=UUID(project["owner_id"]), project_id=UUID(project["id"]), name="Locked")
    db_session.add(gallery)
    await db_session.commit()
    confirmation = {"style": STYLE, "gallery_ids": [str(gallery.id)]}

    session_factory = async_sessionmaker(bind=async_engine, expire_on_commit=False)
    async with session_factory() as writer:
        await writer.execute(select(Gallery.id).where(Gallery.id == gallery.id).with_for_update())
        response = client.post(apply_url, json=confirmation)
        assert response.status_code == 409
        assert response.json()["detail"] == "Project galleries are busy; try again"
    assert client.post(apply_url, json=confirmation).json() == {"applied_count": 1}


@pytest.fixture
def preview_owner(authenticated_client):
    profile = authenticated_client.put("/me", json={"display_name": "Anna Kim"})
    assert profile.status_code == 200
    return UUID(profile.json()["id"])


def _photo(gallery, filename, **fields):
    return Photo(gallery=gallery, object_key=filename, thumbnail_object_key=f"thumb-{filename}.jpg", file_size=1, status=PhotoUploadStatus.SUCCESSFUL, **fields)


def _preview(client, url, **params):
    response = client.get(url, params=params)
    assert response.status_code == 200, response.text
    assert response.headers["Cache-Control"] == "private, no-store"
    return response.json()


@pytest.mark.asyncio
async def test_preview_without_links_rejects_foreign_deleted_and_unlisted_targets(authenticated_client, db_session, preview_owner, invalid_auth_headers):
    client = authenticated_client
    project = Project(owner_id=preview_owner, name="Private", shooting_date=date(2024, 2, 3))
    deleted = Project(owner_id=preview_owner, is_deleted=True)
    hidden = Gallery(owner_id=preview_owner, project=project, name="Hidden", project_visibility="direct_only")
    removed = Gallery(owner_id=preview_owner, project=project, is_deleted=True)
    photo = _photo(hidden, "secret.jpg")
    outside = Gallery(owner_id=preview_owner, project=Project(owner_id=preview_owner), name="Another project")
    db_session.add_all([project, deleted, removed, hidden, photo, outside])
    await db_session.flush()
    project.cover_photo_id = photo.id
    await db_session.commit()

    project_url = f"/projects/{project.id}/appearance-preview"
    gallery_url = f"/galleries/{hidden.id}/appearance-preview"
    assert _preview(client, project_url) == {
        "title": "Private",
        "date": "03.02.2024",
        "photographer": "Anna Kim",
        "cover": None,
        "automatic_cover": None,
        "galleries": [],
        "active_gallery_id": None,
        "photos": [],
        "total_photos": 0,
    }
    assert _preview(client, gallery_url)["cover"]["photo_id"] == str(photo.id)
    assert await db_session.scalar(select(ShareLink.id)) is None
    for gallery_id in (hidden.id, removed.id, outside.id):
        assert client.get(project_url, params={"gallery_id": str(gallery_id)}).status_code == 404
    assert client.get(f"/projects/{deleted.id}/appearance-preview").status_code == 404
    assert client.get(f"/galleries/{removed.id}/appearance-preview").status_code == 404
    token = register_and_login(client, "other@example.org", "password123")
    for url in (gallery_url, project_url):
        assert client.get(url, headers=invalid_auth_headers).status_code == 401
        assert client.get(url, headers={"Authorization": f"Bearer {token}"}).status_code == 404
        assert client.get(url, params={"offset": -1}).status_code == 422


@pytest.mark.asyncio
async def test_direct_and_project_previews_match_public_pages_without_recording_visits(authenticated_client, db_session, preview_owner):
    client = authenticated_client
    project = Project(owner_id=preview_owner, name="Book", shooting_date=date(2025, 4, 6))
    gallery = Gallery(owner_id=preview_owner, project=project, name="Opening", shooting_date=date(2024, 7, 8), public_sort_by="original_filename", public_sort_order="desc")
    other = Gallery(owner_id=preview_owner, project=project, name="Closing", project_position=1)
    video = _photo(gallery, "000.mov", media_type="video", playback_object_key="playback.mp4", duration_ms=3200, width=1920, height=1080)
    images = [_photo(gallery, f"{i:03}.jpg") for i in range(1, 101)]
    images[-1].rotated_object_key = "rotated.jpg"
    pending = _photo(gallery, "pending.jpg")
    pending.status = PhotoUploadStatus.PROCESSING
    selected = _photo(other, "project.jpg")
    direct_link = ShareLink(gallery=gallery)
    project_link = ShareLink(project=project, scope_type="project")
    db_session.add_all([project, gallery, other, video, *images, pending, selected, direct_link, project_link])
    await db_session.flush()
    gallery.cover_photo_id = video.id
    project.cover_photo_id = selected.id
    await db_session.commit()

    direct_url = f"/galleries/{gallery.id}/appearance-preview"
    project_url = f"/projects/{project.id}/appearance-preview"
    direct_pages = [_preview(client, direct_url, offset=offset) for offset in (0, 100)]
    project_pages = [_preview(client, project_url, offset=offset) for offset in (0, 100)]
    assert (await db_session.scalars(select(ShareLink.views))).all() == [0, 0]
    assert client.get(f"/projects/{project.id}").json()["active_viewers_count"] == 0

    navigation = client.get(f"/s/{project_link.id}").json()
    tabs = [{key: tab[key] for key in ("gallery_id", "gallery_name", "photo_count")} for tab in navigation["galleries"]]
    assert [tab["photo_count"] for tab in tabs] == [101, 1]
    expected_ids = [str(photo.id) for photo in reversed(images)] + [str(video.id)]
    for offset, direct, preview in zip((0, 100), direct_pages, project_pages, strict=True):
        params = {"offset": offset, "limit": 100}
        public = client.get(f"/s/{direct_link.id}", params=params).json()
        nested = client.get(f"/s/{project_link.id}/galleries/{gallery.id}", params=params).json()
        assert direct["title"] == public["gallery_name"] == "Opening"
        assert direct["date"] == public["date"] == "08.07.2024"
        assert direct["galleries"] == []
        assert direct["active_gallery_id"] is None
        assert direct["cover"]["photo_id"] == public["cover"]["photo_id"] == str(video.id)
        assert direct["automatic_cover"]["photo_id"] == str(images[-1].id)
        assert "rotated.jpg" in direct["automatic_cover"]["full_url"]
        assert preview["title"] == navigation["project_name"] == "Book"
        assert preview["date"] == navigation["date"] == "06.04.2025"
        assert preview["galleries"] == tabs
        assert preview["active_gallery_id"] == str(gallery.id)
        assert preview["cover"]["photo_id"] == navigation["cover"]["photo_id"] == nested["cover"]["photo_id"] == str(selected.id)
        assert preview["automatic_cover"]["photo_id"] == str(video.id)
        for page in (direct, public, preview, nested):
            assert page["photographer"] == "Anna Kim"
            assert page["total_photos"] == 101
            assert [photo["photo_id"] for photo in page["photos"]] == expected_ids[offset : offset + 100]
    assert navigation["photographer"] == "Anna Kim"
    for page in (direct_pages[1], project_pages[1]):
        item = page["photos"][0]
        assert (item["width"], item["height"], item["duration_ms"]) == (1920, 1080, 3200)
        assert item["media_type"] == "video"
        for media in (item, page["cover"] if page is direct_pages[1] else page["automatic_cover"]):
            assert "playback.mp4" in media["playback_url"] == media["full_url"]
            assert "thumb-000.mov.jpg" in media["thumbnail_url"]


@pytest.mark.asyncio
async def test_hidden_project_cover_falls_back_to_public_tab_when_first_gallery_is_empty(authenticated_client, db_session, preview_owner):
    client = authenticated_client
    project = Project(owner_id=preview_owner, name="Book")
    hidden = Gallery(owner_id=preview_owner, project=project, name="Private", project_visibility="direct_only")
    empty = Gallery(owner_id=preview_owner, project=project, name="Opening", project_position=1)
    listed = Gallery(owner_id=preview_owner, project=project, name="Closing", project_position=2)
    private = _photo(hidden, "private.jpg")
    incomplete = _photo(listed, "a.mov", media_type="video")
    ready = _photo(listed, "b.jpg")
    link = ShareLink(project=project, scope_type="project")
    db_session.add_all([project, hidden, empty, listed, private, incomplete, ready, link])
    await db_session.flush()
    project.cover_photo_id = private.id
    await db_session.commit()

    url = f"/projects/{project.id}/appearance-preview"
    opening = _preview(client, url)
    assert opening["active_gallery_id"] == str(empty.id)
    assert [tab["gallery_id"] for tab in opening["galleries"]] == [str(empty.id), str(listed.id)]
    assert opening["cover"] is opening["automatic_cover"] is None
    assert opening["photos"] == []
    assert opening["total_photos"] == 0
    closing = _preview(client, url, gallery_id=str(listed.id))
    public = client.get(f"/s/{link.id}/galleries/{listed.id}").json()
    assert closing["active_gallery_id"] == str(listed.id)
    assert closing["cover"]["photo_id"] == closing["automatic_cover"]["photo_id"] == public["cover"]["photo_id"] == str(ready.id)
    assert [item["photo_id"] for item in closing["photos"]] == [item["photo_id"] for item in public["photos"]] == [str(ready.id)]
    assert await db_session.scalar(select(Project.cover_photo_id).where(Project.id == project.id)) == private.id


@pytest.mark.asyncio
async def test_project_picker_filters_listed_before_count_and_pagination(authenticated_client, db_session, preview_owner):
    project = Project(owner_id=preview_owner)
    hidden = Gallery(owner_id=preview_owner, project=project, project_visibility="direct_only")
    listed = Gallery(owner_id=preview_owner, project=project, project_position=1)
    private = _photo(hidden, "private.jpg")
    first = _photo(listed, "a.jpg")
    second = _photo(listed, "b.jpg")
    db_session.add_all([project, hidden, listed, private, first, second])
    await db_session.commit()

    url = f"/projects/{project.id}/photos"
    default = authenticated_client.get(url, params={"limit": 1}).json()
    assert default["total"] == 3
    assert [item["id"] for item in default["photos"]] == [str(private.id)]
    for offset, expected in enumerate((first, second)):
        page = authenticated_client.get(url, params={"listed_only": True, "offset": offset, "limit": 1}).json()
        assert page["total"] == 2
        assert [item["id"] for item in page["photos"]] == [str(expected.id)]
