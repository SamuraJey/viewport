from uuid import uuid4

from viewport.downloads import prepare_download_entries
from viewport.models.gallery import Photo, PhotoUploadStatus
from viewport.schemas.download import DownloadQuality


def test_prepare_download_entries_project_name_collisions_keep_archive_order():
    photos = []
    gallery_names = {}
    for index, display_name in enumerate(("x.jpg", "x (1).jpg", "x.jpg", "X.JPG", "x.jpg")):
        gallery_id = uuid4()
        gallery_names[gallery_id] = "Shared gallery"
        photos.append(Photo(gallery_id=gallery_id, object_key=f"gallery-{index}/photo.jpg", thumbnail_object_key=f"gallery-{index}/photo.jpg", file_size=1, display_name=display_name, status=PhotoUploadStatus.SUCCESSFUL))

    entries = prepare_download_entries(photos, quality=DownloadQuality.ORIGINAL, include_videos=False, block_pending_rotations=False, gallery_names=gallery_names)
    assert [entry.filename for entry in entries] == ["Shared gallery - x.jpg", "Shared gallery - x (1).jpg", "Shared gallery - x (2).jpg", "Shared gallery - X (3).JPG", "Shared gallery - x (4).jpg"]
