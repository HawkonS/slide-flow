"""Slide-title extraction regressions using generated, template-neutral decks."""

from __future__ import annotations

from pathlib import Path
import tempfile
import unittest

from lxml import etree
from pptx import Presentation
from pptx.util import Inches, Pt
from pptx.dml.color import RGBColor

from app.core.ppt import apply_template_title, extract_pptx_titles, replace_pptx_title, TitleEditError


P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"


def _q(ns: str, tag: str) -> str:
    return f"{{{ns}}}{tag}"


def _add_layout_textbox(layout, text: str, left: float, top: float, width: float, height: float, size: int = 32) -> None:
    """Add non-placeholder static text to a layout, as a reusable template title."""
    root = layout.part._element
    tree = root.find(f".//{_q(P_NS, 'cSld')}/{_q(P_NS, 'spTree')}")
    ids = [int(el.get("id")) for el in root.iter(_q(P_NS, "cNvPr")) if (el.get("id") or "").isdigit()]
    sp = etree.SubElement(tree, _q(P_NS, "sp"))
    nv = etree.SubElement(sp, _q(P_NS, "nvSpPr"))
    c_nv_pr = etree.SubElement(nv, _q(P_NS, "cNvPr"))
    c_nv_pr.set("id", str((max(ids) if ids else 1) + 1))
    c_nv_pr.set("name", "Layout Title")
    etree.SubElement(nv, _q(P_NS, "cNvSpPr")).set("txBox", "1")
    etree.SubElement(nv, _q(P_NS, "nvPr"))
    sp_pr = etree.SubElement(sp, _q(P_NS, "spPr"))
    xfrm = etree.SubElement(sp_pr, _q(A_NS, "xfrm"))
    off = etree.SubElement(xfrm, _q(A_NS, "off"))
    off.set("x", str(int(Inches(left)))); off.set("y", str(int(Inches(top))))
    ext = etree.SubElement(xfrm, _q(A_NS, "ext"))
    ext.set("cx", str(int(Inches(width)))); ext.set("cy", str(int(Inches(height))))
    tx_body = etree.SubElement(sp, _q(P_NS, "txBody"))
    etree.SubElement(tx_body, _q(A_NS, "bodyPr"))
    etree.SubElement(tx_body, _q(A_NS, "lstStyle"))
    paragraph = etree.SubElement(tx_body, _q(A_NS, "p"))
    run = etree.SubElement(paragraph, _q(A_NS, "r"))
    r_pr = etree.SubElement(run, _q(A_NS, "rPr"))
    r_pr.set("sz", str(size * 100))
    etree.SubElement(run, _q(A_NS, "t")).text = text


def _add_textbox(slide, text: str, left: float, top: float, width: float, height: float, size: int = 28) -> None:
    box = slide.shapes.add_textbox(Inches(left), Inches(top), Inches(width), Inches(height))
    box.text_frame.text = text
    box.text_frame.paragraphs[0].runs[0].font.size = Pt(size)


def _add_group(slide, text: str, group_left: float, group_top: float, size: int = 20) -> None:
    group = slide.shapes.add_group_shape()
    child = group.shapes.add_textbox(Inches(0.1), Inches(0.1), Inches(2), Inches(0.5))
    child.text_frame.text = text
    child.text_frame.paragraphs[0].runs[0].font.size = Pt(size)
    # Set the outer box after adding children: python-pptx recalculates the
    # group's child offset when the first child is inserted.
    group.left = Inches(group_left)
    group.top = Inches(group_top)
    group.width = Inches(4)
    group.height = Inches(1)


class PptTitleExtractionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="slideflow-titles-test-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def save(self, presentation, name: str = "deck.pptx") -> Path:
        path = self.root / name
        presentation.save(path)
        return path

    def test_title_placeholder_wins_over_larger_body_text(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[5])
        slide.shapes.title.text = "标题甲"
        _add_textbox(slide, "更大的正文内容", 0.5, 2.0, 8.0, 1.5, size=40)
        self.assertEqual(extract_pptx_titles(self.save(prs)), ["标题甲"])

    def test_top_left_title_area_prefers_the_topmost_text(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        _add_textbox(slide, "目录乙", 0.6, 0.6, 6.0, 0.8, size=32)
        _add_textbox(slide, "章节丙", 0.6, 3.0, 6.0, 0.8, size=20)
        self.assertEqual(extract_pptx_titles(self.save(prs)), ["目录乙"])

    def test_layout_static_title_is_used_when_slide_has_only_grouped_body(self):
        prs = Presentation()
        layout = prs.slide_layouts[6]
        _add_layout_textbox(layout, "目录", 0.8, 0.6, 3.0, 1.0, size=32)
        slide = prs.slides.add_slide(layout)
        _add_group(slide, "章节 1", 1.0, 3.0, size=20)
        self.assertEqual(extract_pptx_titles(self.save(prs)), ["目录"])

    def test_group_uses_outer_box_instead_of_relative_child_coordinates(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        _add_textbox(slide, "真标题", 0.5, 0.2, 5.0, 0.8, size=32)
        _add_group(slide, "组内正文", 1.0, 3.0, size=20)
        self.assertEqual(extract_pptx_titles(self.save(prs)), ["真标题"])

    def test_layout_placeholder_prompt_is_not_treated_as_title(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[5])
        _add_textbox(slide, "页面真标题", 0.5, 0.2, 5.0, 0.8, size=28)
        # The title layout carries a prompt placeholder; it must not beat the
        # slide's own text.
        self.assertEqual(extract_pptx_titles(self.save(prs)), ["页面真标题"])

    def test_footer_only_slide_has_no_title(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        _add_textbox(slide, "www.example.com", 0.5, 6.8, 4.0, 0.4, size=12)
        self.assertEqual(extract_pptx_titles(self.save(prs)), [""])

    def test_long_title_is_truncated(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[5])
        slide.shapes.title.text = "标题" * 100
        titles = extract_pptx_titles(self.save(prs))
        self.assertEqual(len(titles), 1)
        self.assertEqual(len(titles[0]), 120)
        self.assertTrue(titles[0].endswith("…"))

    def test_unreadable_file_returns_no_titles(self):
        path = self.root / "broken.pptx"
        path.write_bytes(b"not a pptx")
        self.assertEqual(extract_pptx_titles(path), [])


class PptTitleRewriteTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="slideflow-title-write-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def save(self, presentation, name="source.pptx") -> Path:
        path = self.root / name
        presentation.save(path)
        return path

    def test_rewrites_placeholder_into_new_file_and_preserves_typography(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[5])
        slide.shapes.title.text = "旧标题"
        run = slide.shapes.title.text_frame.paragraphs[0].runs[0]
        run.font.size = Pt(36)
        run.font.bold = True
        run.font.name = "Arial"
        run.font.color.rgb = RGBColor(255, 0, 0)
        source = self.save(prs)
        original = source.read_bytes()
        target = self.root / "target.pptx"

        old_title = replace_pptx_title(source, target, "新标题 测试")

        self.assertEqual(old_title, "旧标题")
        self.assertEqual(source.read_bytes(), original)
        self.assertEqual(extract_pptx_titles(target), ["新标题 测试"])
        rewritten = Presentation(target).slides[0].shapes.title.text_frame.paragraphs[0].runs[0]
        self.assertEqual(rewritten.font.size.pt, 36)
        self.assertTrue(rewritten.font.bold)
        self.assertEqual(rewritten.font.name, "Arial")
        self.assertEqual(str(rewritten.font.color.rgb), "FF0000")

    def test_collapses_multiple_paragraphs_into_one_formatted_title(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[5])
        title = slide.shapes.title
        title.text_frame.text = "第一段"
        title.text_frame.add_paragraph().text = "第二段"
        title.text_frame.paragraphs[0].runs[0].font.size = Pt(28)
        source = self.save(prs)
        target = self.root / "target.pptx"

        replace_pptx_title(source, target, "只有一个标题")

        rewritten = Presentation(target).slides[0].shapes.title.text_frame
        self.assertEqual(rewritten.text, "只有一个标题")
        self.assertEqual(len(rewritten.paragraphs), 1)
        self.assertEqual(rewritten.paragraphs[0].runs[0].font.size.pt, 28)

    def test_rejects_inferred_text_box_title_without_writing_target(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        _add_textbox(slide, "左上角标题", 0.4, 0.2, 6, 1, size=32)
        source = self.save(prs)
        target = self.root / "target.pptx"
        with self.assertRaises(TitleEditError) as raised:
            replace_pptx_title(source, target, "新标题")
        self.assertEqual(raised.exception.reason, "no_title_placeholder")
        self.assertFalse(target.exists())

    def test_template_title_replaces_inferred_textbox_and_keeps_template_style(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        _add_textbox(slide, "旧标题", 0.4, 0.2, 6, 1, size=32)
        _add_textbox(slide, "正文内容", 0.4, 2.5, 6, 1, size=20)
        source = self.save(prs)

        template_prs = Presentation()
        title_slide = template_prs.slides.add_slide(template_prs.slide_layouts[5])
        title_slide.shapes.title.text = "模板标题"
        run = title_slide.shapes.title.text_frame.paragraphs[0].runs[0]
        run.font.size = Pt(40)
        run.font.bold = True
        run.font.name = "Arial"
        run.font.color.rgb = RGBColor(20, 40, 200)
        template = self.root / "template.pptx"
        template_prs.save(template)
        target = self.root / "target.pptx"

        result = apply_template_title(source, template, target, "新标题 测试")

        self.assertEqual(result["old_title"], "旧标题")
        rewritten = Presentation(target)
        slide2 = rewritten.slides[0]
        self.assertIsNotNone(slide2.shapes.title)
        self.assertEqual(slide2.shapes.title.text, "新标题 测试")
        self.assertEqual(extract_pptx_titles(target), ["新标题 测试"])
        self.assertFalse(any(getattr(shape, "has_text_frame", False) and shape.text == "旧标题" for shape in slide2.shapes))
        self.assertTrue(any(getattr(shape, "has_text_frame", False) and shape.text == "正文内容" for shape in slide2.shapes))
        new_run = slide2.shapes.title.text_frame.paragraphs[0].runs[0]
        self.assertEqual(new_run.font.size.pt, 40)
        self.assertTrue(new_run.font.bold)
        self.assertEqual(new_run.font.name, "Arial")
        self.assertEqual(str(new_run.font.color.rgb), "1428C8")
        layout_title = next(
            shape for shape in slide2.slide_layout.shapes
            if getattr(shape, "is_placeholder", False) and shape.placeholder_format.idx == 0
        )
        self.assertIsNotNone(layout_title)

    def test_template_fallback_removes_real_top_heading_but_keeps_grouped_body_label(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        _add_textbox(slide, "真正的页面标题：一段很长的完整标题", 0.27, 0.3, 9.0, 0.5, size=28)
        _add_textbox(slide, "面向 AI Agent 的副标题说明", 0.2, 0.9, 9.0, 0.4, size=14)
        _add_group(slide, "业务智能体（Agent）", 0.2, 1.7, size=20)
        source = self.save(prs)
        template_prs = Presentation()
        title_slide = template_prs.slides.add_slide(template_prs.slide_layouts[5])
        title_slide.shapes.title.text = "模板标题"
        template = self.root / "template.pptx"
        template_prs.save(template)
        target = self.root / "target.pptx"

        result = apply_template_title(source, template, target, "新标题")

        self.assertEqual(result["old_title"], "真正的页面标题：一段很长的完整标题")
        rewritten = Presentation(target).slides[0]
        texts = []
        def walk(shapes):
            for shape in shapes:
                if getattr(shape, "has_text_frame", False) and shape.text:
                    texts.append(shape.text)
                if getattr(shape, "shape_type", None) == 6:
                    walk(shape.shapes)
        walk(rewritten.shapes)
        self.assertIn("业务智能体（Agent）", texts)
        self.assertIn("面向 AI Agent 的副标题说明", texts)
        self.assertNotIn("真正的页面标题：一段很长的完整标题", texts)
        self.assertEqual(rewritten.shapes.title.text, "新标题")

    def test_template_without_title_placeholder_is_rejected_without_writing(self):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        _add_textbox(slide, "旧标题", 0.4, 0.2, 6, 1, size=32)
        source = self.save(prs)
        template_prs = Presentation()
        template_prs.slides.add_slide(template_prs.slide_layouts[6])
        template = self.root / "no-title-template.pptx"
        template_prs.save(template)
        target = self.root / "target.pptx"
        with self.assertRaises(TitleEditError) as raised:
            apply_template_title(source, template, target, "新标题")
        self.assertEqual(raised.exception.reason, "template_no_title_placeholder")
        self.assertFalse(target.exists())

    def test_rejects_multi_slide_and_source_overwrite(self):
        prs = Presentation()
        for _ in range(2):
            slide = prs.slides.add_slide(prs.slide_layouts[5])
            slide.shapes.title.text = "标题"
        source = self.save(prs)
        with self.assertRaises(TitleEditError) as multi:
            replace_pptx_title(source, self.root / "target.pptx", "新标题")
        self.assertEqual(multi.exception.reason, "not_single_slide")

        single = Presentation()
        single.slides.add_slide(single.slide_layouts[5]).shapes.title.text = "旧标题"
        one = self.save(single, "one.pptx")
        with self.assertRaises(ValueError):
            replace_pptx_title(one, one, "新标题")


if __name__ == "__main__":
    unittest.main()
