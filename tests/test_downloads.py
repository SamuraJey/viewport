from uuid import uuid4

from viewport.downloads import DownloadSource, build_download_entries
from viewport.schemas.download import DownloadQuality


def test_prepare_download_entries_project_name_collisions_keep_archive_order():
    sources = [
        DownloadSource(uuid4(), name, f"gallery-{index}/photo.jpg", "image", (uuid4(), "Shared gallery"))
        for index, name in enumerate(("x.jpg", "x (1).jpg", "x.jpg", "X.JPG", "x.jpg"))
    ]
    entries = build_download_entries(sources, DownloadQuality.ORIGINAL)
    assert [entry.filename for entry in entries] == ["Shared gallery - x.jpg", "Shared gallery - x (1).jpg", "Shared gallery - x (2).jpg", "Shared gallery - X (3).JPG", "Shared gallery - x (4).jpg"]
