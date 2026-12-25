"""Rendering must not be blocked by a large embedded video on a slide.

A single-page PPTX used to carry the whole video payload, so a slide whose
visible content is small could exceed the 120 MiB per-page render limit. The
render split now drops embedded audio/video (keeping the poster image) while
downloads keep the original media.
"""

from __future__ import annotations

import os
import re
import tempfile
import unittest
import zipfile
from pathlib import Path

from PIL import Image
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE
from pptx.util import Inches

from app.core.ppt import split_pptx_to_single_pages
from app.services.resource_import.validation import _validate_import_ppt_package


def build_deck(path: Path, *, video_bytes: int | None = None) -> None:
    """Write a 3-slide deck whose middle slide embeds a video with a poster."""
    deck = Presentation()
    first = deck.slides.add_slide(deck.slide_layouts[6])
    first.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1)).text_frame.text = "第 1 页"
    if video_bytes is not None:
        clip = path.parent / "clip.m4v"
        clip.write_bytes(os.urandom(video_bytes))
        poster = path.parent / "poster.png"
        Image.new("RGB", (64, 36), "red").save(poster)
        middle = deck.slides.add_slide(deck.slide_layouts[6])
        middle.shapes.add_movie(
            str(clip), 0, 0, Inches(3), Inches(2),
            poster_frame_image=str(poster), mime_type="video/mp4",
        )
    last = deck.slides.add_slide(deck.slide_layouts[6])
    last.shapes.add_textbox(Inches(1), Inches(1), Inches(4), Inches(1)).text_frame.text = "第 3 页"
    deck.save(path)


def media_parts(page: Path) -> list[str]:
    with zipfile.ZipFile(page) as archive:
        return sorted(name for name in archive.namelist() if name.startswith("ppt/media/"))


def dangling_relationship_ids(page: Path) -> set[str]:
    with zipfile.ZipFile(page) as archive:
        dangling: set[str] = set()
        for name in archive.namelist():
            if not name.endswith(".xml") or name.endswith(".rels"):
                continue
            rels_name = f"{name.rsplit('/', 1)[0]}/_rels/{name.rsplit('/', 1)[-1]}.rels"
            used = set(re.findall(rb'r:(?:id|embed|link)="([^"]+)"', archive.read(name)))
            used.discard(b"")
            if not used:
                continue
            declared = (
                set(re.findall(rb'Id="([^"]+)"', archive.read(rels_name)))
                if rels_name in archive.namelist() else set()
            )
            dangling |= {item.decode() for item in used - declared}
        return dangling


class EmbeddedMediaSplitTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="slideflow-media-split-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)

    def test_render_split_drops_video_payload_and_keeps_the_poster(self):
        source = self.root / "deck.pptx"
        build_deck(source, video_bytes=2 * 1024 * 1024)
        with zipfile.ZipFile(source) as archive:
            self.assertIn("ppt/media/media1.m4v", archive.namelist())

        pages = split_pptx_to_single_pages(
            source, self.root / "render-pages", strip_embedded_media=True,
        )

        self.assertEqual(len(pages), 3)
        video_page = pages[1]
        self.assertLess(video_page.stat().st_size, 1024 * 1024)
        self.assertEqual(media_parts(video_page), ["ppt/media/image1.png"])
        with zipfile.ZipFile(video_page) as archive:
            slide_xml = archive.read("ppt/slides/slide2.xml")
            rels_xml = archive.read("ppt/slides/_rels/slide2.xml.rels")
        for marker in (b"videoFile", b"p14:media", b"<p:timing", b"ppaction://media"):
            self.assertNotIn(marker, slide_xml)
        self.assertNotIn(b"/video", rels_xml)
        self.assertNotIn(b"/relationships/media", rels_xml)
        self.assertIn(b"image1.png", rels_xml)
        self.assertEqual(dangling_relationship_ids(video_page), set())
        _validate_import_ppt_package(video_page)

        opened = Presentation(video_page)
        self.assertEqual(len(opened.slides), 1)
        self.assertEqual(
            [shape.shape_type for shape in opened.slides[0].shapes],
            [MSO_SHAPE_TYPE.PICTURE],
        )

    def test_split_without_media_strip_keeps_video_for_downloads(self):
        source = self.root / "deck.pptx"
        build_deck(source, video_bytes=64 * 1024)

        pages = split_pptx_to_single_pages(source, self.root / "download-pages")

        self.assertIn("ppt/media/media1.m4v", media_parts(pages[1]))
        self.assertEqual(dangling_relationship_ids(pages[1]), set())

    def test_strip_is_opt_in_for_decks_without_embedded_media(self):
        source = self.root / "plain.pptx"
        build_deck(source)

        pages = split_pptx_to_single_pages(
            source, self.root / "plain-pages", strip_embedded_media=True,
        )

        self.assertEqual(len(pages), 2)
        self.assertEqual(media_parts(pages[0]), [])
        self.assertEqual(dangling_relationship_ids(pages[0]), set())


if __name__ == "__main__":
    unittest.main()
