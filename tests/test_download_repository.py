from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from viewport.models.gallery import Gallery, Photo, PhotoUploadStatus, ProjectVisibility
from viewport.models.project import Project
from viewport.models.user import User
from viewport.photo_rotation import get_photo_delivery_key
from viewport.repositories.downloads import DownloadRepository, DownloadScope
from viewport.schemas.download import DownloadQuality


async def _project(db: AsyncSession) -> tuple[UUID, UUID]:
    owner_id, project_id = uuid4(), uuid4()
    db.add(User(id=owner_id, email="download-repository@example.com", password_hash="fixture"))
    await db.flush()
    db.add(Project(id=project_id, owner_id=owner_id))
    await db.flush()
    return owner_id, project_id


async def _gallery(db: AsyncSession, owner_id: UUID, project_id: UUID, name: str, **kwargs) -> UUID:
    gallery_id = uuid4()
    db.add(Gallery(id=gallery_id, owner_id=owner_id, project_id=project_id, name=name, **kwargs))
    await db.flush()
    return gallery_id


def _photo(db: AsyncSession, gallery_id: UUID, name: str, **kwargs) -> Photo:
    photo = Photo(id=uuid4(), gallery_id=gallery_id, display_name=name, object_key=f"{gallery_id}/{name}", thumbnail_object_key="", file_size=10, **kwargs)
    db.add(photo)
    return photo


async def test_selected_authorization_precedes_rotation_and_filtering(db_session: AsyncSession) -> None:
    owner_id, project_id = await _project(db_session)
    gallery = await _gallery(db_session, owner_id, project_id, "selection")
    foreign = await _gallery(db_session, owner_id, project_id, "outside selection gallery")
    first = _photo(db_session, gallery, "z.jpg", status=PhotoUploadStatus.SUCCESSFUL, publication_object_key="pub-z", publication_file_size=3)
    second = _photo(db_session, gallery, "a.jpg", status=PhotoUploadStatus.SUCCESSFUL, publication_object_key="pub-a", publication_file_size=2)
    pending = _photo(db_session, gallery, "p.jpg", status=PhotoUploadStatus.SUCCESSFUL, rotation_status="pending")
    unfinished = _photo(db_session, gallery, "u.jpg", status=PhotoUploadStatus.PROCESSING)
    foreign_unfinished = _photo(db_session, foreign, "f.jpg", status=PhotoUploadStatus.PROCESSING)
    await db_session.commit()
    repo = DownloadRepository(db_session)

    def scope(*photo_ids: UUID) -> DownloadScope:
        return DownloadScope(gallery_id=gallery, owner_id=owner_id, selected_ids=photo_ids)

    selection = scope(first.id, unfinished.id, second.id, first.id)
    estimate = await repo.estimate(selection, include_videos=False)
    assert (estimate.image_count, estimate.original_size_bytes, estimate.publication_size_bytes) == (2, 20, 5)
    archive = await repo.entries(selection, quality=DownloadQuality.PUBLICATION, include_videos=False)
    assert [(entry.filename, entry.object_key) for entry in archive.entries] == [("z_publication.jpg", "pub-z"), ("a_publication.jpg", "pub-a")]

    for selected, status, message in (
        (scope(pending.id, foreign_unfinished.id), 404, "One or more selected photos were not found"),
        (scope(pending.id), 409, "Photo rotations are still saving"),
    ):
        for call in (repo.estimate(selected, include_videos=False), repo.entries(selected, quality=DownloadQuality.PUBLICATION, include_videos=False)):
            with pytest.raises(HTTPException) as exc:
                await call
            assert (exc.value.status_code, exc.value.detail) == (status, message)


async def test_public_project_uses_listed_gallery_order_and_published_delivery(db_session: AsyncSession) -> None:
    owner_id, project_id = await _project(db_session)
    later = await _gallery(db_session, owner_id, project_id, "later", project_position=7)
    earlier = await _gallery(db_session, owner_id, project_id, "earlier", project_position=2)
    hidden = await _gallery(db_session, owner_id, project_id, "hidden", project_visibility=ProjectVisibility.DIRECT_ONLY.value)
    deleted = await _gallery(db_session, owner_id, project_id, "deleted", is_deleted=True)
    _photo(db_session, earlier, "z.jpg", status=PhotoUploadStatus.SUCCESSFUL, rotation_status="processing", rotated_object_key="published-z", publication_object_key="pub-z", publication_file_size=3)
    _photo(db_session, earlier, "a.mp4", status=PhotoUploadStatus.SUCCESSFUL, media_type="video")
    _photo(db_session, later, "b.jpg", status=PhotoUploadStatus.SUCCESSFUL, publication_object_key="", publication_file_size=2)
    _photo(db_session, hidden, "hidden.jpg", status=PhotoUploadStatus.SUCCESSFUL)
    _photo(db_session, deleted, "deleted.jpg", status=PhotoUploadStatus.SUCCESSFUL)
    await db_session.commit()
    repo = DownloadRepository(db_session)
    project_scope = DownloadScope(project_id=project_id)

    estimate = await repo.estimate(project_scope, include_videos=False)
    assert estimate.model_dump() == {
        "image_count": 2,
        "video_count": 0,
        "available_video_count": 1,
        "original_size_bytes": 20,
        "publication_size_bytes": None,
        "publication_pending_count": 1,
    }
    archive = await repo.entries(project_scope, quality=DownloadQuality.ORIGINAL, include_videos=True)
    assert [(entry.filename, entry.object_key) for entry in archive.entries] == [
        ("earlier - a.mp4", f"{earlier}/a.mp4"),
        ("earlier - z.jpg", "published-z"),
        ("later - b.jpg", f"{later}/b.jpg"),
    ]
    await repo.check(project_scope, quality=DownloadQuality.ORIGINAL, include_videos=False)
    with pytest.raises(HTTPException) as unavailable:
        await repo.check(project_scope, quality=DownloadQuality.PUBLICATION, include_videos=False)
    assert (unavailable.value.status_code, unavailable.value.detail) == (409, "Publication files are not ready")

    hidden_scope = DownloadScope(project_id=project_id, gallery_id=hidden)
    with pytest.raises(HTTPException) as not_found:
        await repo.estimate(hidden_scope, include_videos=True)
    assert (not_found.value.status_code, not_found.value.detail) == (404, "Gallery not found")
    assert (await repo.estimate(DownloadScope(gallery_id=hidden), include_videos=True)).image_count == 1

    gallery_scope = DownloadScope(project_id=project_id, gallery_id=earlier)
    estimate = await repo.estimate(gallery_scope, include_videos=True)
    assert (estimate.image_count, estimate.video_count, estimate.publication_size_bytes) == (1, 1, 13)
    await repo.check(gallery_scope, quality=DownloadQuality.PUBLICATION, include_videos=True)
    archive = await repo.entries(gallery_scope, quality=DownloadQuality.PUBLICATION, include_videos=True)
    assert archive.gallery_name == "earlier"
    assert [entry.filename for entry in archive.entries] == ["a.mp4", "z_publication.jpg"]


async def test_original_download_sql_delivery_key_matches_shared_policy(db_session: AsyncSession) -> None:
    owner_id, project_id = await _project(db_session)
    gallery_id = await _gallery(db_session, owner_id, project_id, "delivery")
    cases = ("rotated.jpg", "", None)
    expected_by_filename = {}
    for index, rotated_key in enumerate(cases):
        filename = f"{index}.jpg"
        photo = _photo(
            db_session,
            gallery_id,
            filename,
            rotated_object_key=rotated_key,
            status=PhotoUploadStatus.SUCCESSFUL,
        )
        expected_by_filename[filename] = get_photo_delivery_key(photo)
    await db_session.commit()

    archive = await DownloadRepository(db_session).entries(
        DownloadScope(gallery_id=gallery_id, owner_id=owner_id),
        quality=DownloadQuality.ORIGINAL,
        include_videos=False,
    )
    actual = {entry.filename: entry.object_key for entry in archive.entries}
    assert actual == expected_by_filename
