"""Tests for ZIP naming and Content-Disposition utilities."""

import pytest

from viewport.zip_utils import ZipEntryNameAllocator, make_content_disposition_header


class TestZipEntryNameAllocator:
    def test_preserves_order_and_case_insensitive_collisions(self):
        allocator = ZipEntryNameAllocator()
        assert [allocator.make_unique(name) for name in ("A.jpg", "a.jpg", "a.jpg")] == ["A.jpg", "a (1).jpg", "a (2).jpg"]

    def test_preserves_occupied_suffix_and_utf8_limit(self):
        allocator = ZipEntryNameAllocator()
        outputs = [allocator.make_unique(name) for name in ("x.jpg", "x (1).jpg", "X.JPG", "x.jpg")]
        assert outputs == ["x.jpg", "x (1).jpg", "X (2).JPG", "x (3).jpg"]

        long_name = f"{'я' * 124}.jpg"
        assert allocator.make_unique(long_name) == long_name
        numbered = allocator.make_unique(long_name)
        assert numbered.endswith(" (1).jpg")
        assert len(numbered.encode("utf-8")) <= 255
        assert numbered.encode("utf-8").decode("utf-8") == numbered

    def test_keeps_casefold_alias_cursors_independent(self):
        allocator = ZipEntryNameAllocator()
        assert allocator.make_unique("Straße.jpg") == "Straße.jpg"
        assert allocator.make_unique("STRASSE.JPG") == "STRASSE (1).JPG"
        assert allocator.make_unique("Straße.jpg") == "Straße (2).jpg"

    def test_handles_impossible_extension_budget_with_numbering(self):
        allocator = ZipEntryNameAllocator()
        long_extension = "x." + "e" * 253
        assert len(long_extension.encode("utf-8")) == 255
        assert allocator.make_unique(long_extension) == long_extension
        numbered = allocator.make_unique(long_extension)
        assert len(numbered.encode("utf-8")) <= 255
        assert numbered.startswith("file (1)")
        assert numbered != long_extension

    def test_preserves_trailing_stem_punctuation_when_not_truncated(self):
        allocator = ZipEntryNameAllocator()
        assert allocator.make_unique("file..jpg") == "file..jpg"
        assert allocator.make_unique("file..jpg") == "file. (1).jpg"
        assert allocator.make_unique("file .jpg") == "file .jpg"
        assert allocator.make_unique("file .jpg") == "file  (1).jpg"


class TestMakeContentDispositionHeader:
    """Test that make_content_disposition_header always produces latin-1 safe output."""

    @staticmethod
    def _assert_latin1_safe(header: str) -> None:
        try:
            header.encode("latin-1")
        except UnicodeEncodeError as exc:
            pytest.fail(f"Header not latin-1 safe: {header!r} → {exc}")

    def test_pure_ascii_uses_simple_filename(self):
        header = make_content_disposition_header("my_gallery.zip")
        assert header == 'attachment; filename="my_gallery.zip"'
        self._assert_latin1_safe(header)

    def test_ascii_with_spaces(self):
        header = make_content_disposition_header("my gallery.zip")
        assert header == 'attachment; filename="my gallery.zip"'
        self._assert_latin1_safe(header)

    def test_ascii_with_punctuation(self):
        header = make_content_disposition_header("photo_(1).zip")
        assert header == 'attachment; filename="photo_(1).zip"'
        self._assert_latin1_safe(header)

    def test_cyrillic_falls_back_to_rfc5987(self):
        header = make_content_disposition_header("Галерея.zip")
        assert "filename*=" in header and "UTF-8" in header
        self._assert_latin1_safe(header)

    def test_accented_latin1_but_not_ascii(self):
        header = make_content_disposition_header("Galería.zip")
        assert "filename*=" in header and "Galeria.zip" in header
        self._assert_latin1_safe(header)

    def test_pure_cjk_falls_back_to_download(self):
        header = make_content_disposition_header("フォト.zip")
        assert "filename*=" in header and 'filename="download"' in header
        self._assert_latin1_safe(header)

    def test_german_umlaut(self):
        header = make_content_disposition_header("München.zip")
        assert "filename*=" in header
        assert "Muenchen.zip" in header or "Munchen.zip" in header
        self._assert_latin1_safe(header)

    def test_french_accents(self):
        header = make_content_disposition_header("Noël_élève.zip")
        assert "filename*=" in header
        self._assert_latin1_safe(header)

    def test_mixed_ascii_and_cyrillic(self):
        header = make_content_disposition_header("2024-Галерея.zip")
        assert "filename*=" in header and 'filename="2024-' in header
        self._assert_latin1_safe(header)

    def test_emoji(self):
        header = make_content_disposition_header("😀.zip")
        assert "filename*=" in header and 'filename="download"' in header
        self._assert_latin1_safe(header)

    def test_empty_string_safe(self):
        self._assert_latin1_safe(make_content_disposition_header(""))

    @pytest.mark.parametrize("filename", ["...zip", ".zip", "..zip"])
    def test_dot_only_filename_falls_back(self, filename):
        self._assert_latin1_safe(make_content_disposition_header(filename))

    @pytest.mark.parametrize("filename", ["a" * 100 + ".zip", "Галерея " * 50 + ".zip"])
    def test_very_long_filename(self, filename):
        self._assert_latin1_safe(make_content_disposition_header(filename))

    def test_regression_non_ascii_gallery_name(self):
        from viewport.zip_utils import sanitize_zip_entry_name

        safe = sanitize_zip_entry_name("Свадьба", fallback="gallery_default")
        header = make_content_disposition_header(f"{safe}.zip")
        self._assert_latin1_safe(header)
        assert "filename*=" in header

    def test_regression_chinese_gallery_name(self):
        from viewport.zip_utils import sanitize_zip_entry_name

        safe = sanitize_zip_entry_name("婚礼照片", fallback="gallery_default")
        header = make_content_disposition_header(f"{safe}.zip")
        self._assert_latin1_safe(header)
        assert "filename*=UTF-8" in header and 'filename="download"' in header
