"""Best-effort extraction of the visible title for each slide.

The extractor deliberately avoids OCR and body-text guessing. It prefers the
slide's real title placeholder; when that is absent it looks for the text a
presenter would consider the page title: the top-left title area of the slide,
then static text placed in the slide layout or master.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import copy
import logging
import re

logger = logging.getLogger(__name__)

MAX_TITLE_LENGTH = 120
_TITLE_TOP_LIMIT = 0.45
_TITLE_LEFT_LIMIT = 0.60
_LAYOUT_PENALTY = 30.0
_MASTER_PENALTY = 40.0
_WHITESPACE_RE = re.compile(r"[\u0000-\u001f\u007f\u200b-\u200d\ufeff\s]+")
_URL_RE = re.compile(r"(?:https?://\S+|www\.\S+|\S+@\S+\.\S+)", re.IGNORECASE)


@dataclass(frozen=True)
class _Candidate:
    score: float
    text: str
    shape: object | None = None
    origin: str = "slide"


def _clean_title(value: str) -> str:
    text = _WHITESPACE_RE.sub(" ", value or "").strip()
    if len(text) > MAX_TITLE_LENGTH:
        text = text[: MAX_TITLE_LENGTH - 1].rstrip() + "…"
    return text


def _iter_text_shapes(shapes, parent_box=None):
    """Yield (shape, box), using the outer group box for grouped children.

    ``python-pptx`` exposes child coordinates inside a group relative to the
    group. Scoring those raw values would make grouped body items look like
    top-left titles, so grouped children inherit the enclosing group's box.
    """
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    for shape in shapes:
        box = parent_box or (shape.left, shape.top, shape.width, shape.height)
        if getattr(shape, "shape_type", None) == MSO_SHAPE_TYPE.GROUP:
            yield from _iter_text_shapes(shape.shapes, box)
        else:
            yield shape, box


def _first_text(shape) -> str:
    if not getattr(shape, "has_text_frame", False):
        return ""
    for paragraph in shape.text_frame.paragraphs:
        value = "".join(run.text for run in paragraph.runs) or paragraph.text
        value = _clean_title(value)
        if value:
            return value
    return ""


def _max_font_size(shape) -> float:
    sizes: list[float] = []
    for paragraph in shape.text_frame.paragraphs:
        if paragraph.font.size is not None:
            sizes.append(float(paragraph.font.size.pt))
        for run in paragraph.runs:
            if run.font.size is not None:
                sizes.append(float(run.font.size.pt))
    return max(sizes) if sizes else 0.0


def _placeholder_type(shape):
    try:
        if not getattr(shape, "is_placeholder", False):
            return None
        return shape.placeholder_format.type
    except Exception:
        return None


def _is_skipped_placeholder(shape) -> bool:
    from pptx.enum.shapes import PP_PLACEHOLDER

    return _placeholder_type(shape) in {
        PP_PLACEHOLDER.FOOTER,
        PP_PLACEHOLDER.SLIDE_NUMBER,
        PP_PLACEHOLDER.DATE,
    }


def _candidates(shapes, level: str, slide_width: float, slide_height: float, *, skip_placeholders: bool):
    from pptx.enum.shapes import PP_PLACEHOLDER

    result: list[_Candidate] = []
    for shape, box in _iter_text_shapes(shapes):
        if not getattr(shape, "has_text_frame", False):
            continue
        if getattr(shape, "has_table", False) or getattr(shape, "has_chart", False):
            continue
        if _is_skipped_placeholder(shape):
            continue
        placeholder_type = _placeholder_type(shape)
        # Layout/master placeholders contain prompt text that is not rendered
        # on the slide. Only non-placeholder static design text is inherited.
        if skip_placeholders and placeholder_type is not None:
            continue
        text = _first_text(shape)
        if not text or not any(char.isalnum() for char in text):
            continue
        if _URL_RE.fullmatch(text):
            continue

        left, top, width, height = (float(value or 0) for value in box)
        top_ratio = top / slide_height if slide_height else 0.0
        left_ratio = left / slide_width if slide_width else 0.0
        if top_ratio > _TITLE_TOP_LIMIT or left_ratio > _TITLE_LEFT_LIMIT:
            continue

        area_ratio = 0.0
        if slide_width and slide_height:
            area_ratio = min((width / slide_width) * (height / slide_height), 1.0)
        score = (1.0 - min(top_ratio, 1.0)) * 100.0
        score += (1.0 - min(left_ratio, 1.0)) * 15.0
        score += min(_max_font_size(shape), 72.0) * 2.0
        score += area_ratio * 15.0
        if placeholder_type in (PP_PLACEHOLDER.TITLE, PP_PLACEHOLDER.CENTER_TITLE):
            score += 1000.0
        elif placeholder_type == PP_PLACEHOLDER.SUBTITLE:
            score += 100.0
        if level == "layout":
            score -= _LAYOUT_PENALTY
        elif level == "master":
            score -= _MASTER_PENALTY
        if len(text) <= 1:
            score -= 20.0
        elif len(text) <= 40:
            score += 5.0
        else:
            score -= min((len(text) - 40) * 0.3, 30.0)
        result.append(_Candidate(score, text, shape, level))
    return result


def _layout_candidates(slide, slide_width: float, slide_height: float, cache: dict[int, list[_Candidate]]):
    layout = slide.slide_layout
    key = id(layout)
    if key not in cache:
        cache[key] = _candidates(
            layout.shapes, "layout", slide_width, slide_height, skip_placeholders=True,
        )
    return cache[key]


def _master_candidates(slide, slide_width: float, slide_height: float, cache: dict[int, list[_Candidate]]):
    master = slide.slide_layout.slide_master
    key = id(master)
    if key not in cache:
        cache[key] = _candidates(
            master.shapes, "master", slide_width, slide_height, skip_placeholders=True,
        )
    return cache[key]


def _title_placeholder_text(slide) -> str:
    title = slide.shapes.title
    return _first_text(title) if title is not None else ""


def extract_pptx_titles(pptx_path: Path) -> list[str]:
    """Return one best-effort title per slide, aligned with slide order.

    A title placeholder is authoritative. Without one, the slide's top-left
    title area is used, followed by static text from the matching layout and
    master. An empty string means no title was found and the caller should
    fall back to its own naming scheme.
    """
    try:
        from pptx import Presentation
    except ImportError:
        logger.warning("缺少 python-pptx，无法提取 PPT 标题")
        return []

    try:
        presentation = Presentation(str(pptx_path))
    except Exception:
        logger.warning("PPT 标题提取失败，将使用默认命名: %s", pptx_path.name)
        return []

    slide_width = float(presentation.slide_width or 0) or 1.0
    slide_height = float(presentation.slide_height or 0) or 1.0
    layout_cache: dict[int, list[_Candidate]] = {}
    master_cache: dict[int, list[_Candidate]] = {}
    titles: list[str] = []

    for slide in presentation.slides:
        try:
            direct = _title_placeholder_text(slide)
            if direct:
                titles.append(direct)
                continue
            candidates = _candidates(
                slide.shapes, "slide", slide_width, slide_height, skip_placeholders=False,
            )
            candidates += _layout_candidates(slide, slide_width, slide_height, layout_cache)
            try:
                candidates += _master_candidates(slide, slide_width, slide_height, master_cache)
            except Exception:
                logger.warning("读取 PPT 母版标题文字失败")
            candidates.sort(key=lambda candidate: candidate.score, reverse=True)
            titles.append(candidates[0].text if candidates else "")
        except Exception:
            logger.warning("单页 PPT 标题提取失败，将使用默认命名")
            titles.append("")
    return titles


class TitleEditError(ValueError):
    """The slide title cannot be rewritten automatically."""

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason


def _paragraph_text(paragraph) -> str:
    return _clean_title("".join(run.text for run in paragraph.runs) or paragraph.text)


def _apply_title_text(title_shape, title_text: str) -> None:
    from pptx.oxml.ns import qn

    text_frame = title_shape.text_frame
    paragraphs = list(text_frame.paragraphs)
    if not paragraphs:
        paragraphs = [text_frame.add_paragraph()]

    keep = next((paragraph for paragraph in paragraphs if _paragraph_text(paragraph)), paragraphs[0])
    source_run = next(
        (run for run in keep.runs if run.text),
        next((run for run in keep.runs), None),
    )
    if source_run is None:
        source_run = next(
            (run for paragraph in paragraphs for run in paragraph.runs if run.text),
            None,
        )
    source_rpr = None
    if source_run is not None and source_run._r.rPr is not None:
        source_rpr = copy.deepcopy(source_run._r.rPr)

    # Keep the chosen paragraph's paragraph properties, then replace its runs
    # with one run that carries the original first-run typography.
    for paragraph in paragraphs:
        if paragraph._p is not keep._p:
            paragraph._p.getparent().remove(paragraph._p)
    for child in list(keep._p):
        if child.tag != qn("a:pPr"):
            keep._p.remove(child)

    new_run = keep.add_run()
    new_run.text = title_text
    if source_rpr is not None:
        run_rpr = new_run._r.get_or_add_rPr()
        for name, value in source_rpr.attrib.items():
            run_rpr.set(name, value)
        for child in source_rpr:
            run_rpr.append(copy.deepcopy(child))


def replace_pptx_title(source_path: Path, target_path: Path, new_title: str) -> str:
    """Rewrite the real title placeholder into a new file and return the old title.

    Only a slide-level title placeholder is accepted. Inferred text boxes and
    layout/master titles are deliberately rejected so an unrelated piece of
    design text is never rewritten. The source file is never modified.
    """
    from pptx import Presentation

    title_text = _clean_title(new_title)
    if not title_text:
        raise TitleEditError("empty_title", "标题不能为空")
    if len(title_text) > MAX_TITLE_LENGTH:
        raise TitleEditError("title_too_long", f"标题不能超过 {MAX_TITLE_LENGTH} 个字符")
    if source_path.resolve() == target_path.resolve():
        raise ValueError("replace_pptx_title 必须写入新文件，不能覆盖源文件")

    try:
        presentation = Presentation(str(source_path))
    except Exception as exc:
        raise TitleEditError("source_unavailable", "无法读取当前版本的 PPT 源文件") from exc
    if len(presentation.slides) != 1:
        raise TitleEditError("not_single_slide", "仅单页 PPT 支持标题联动")

    slide = presentation.slides[0]
    try:
        title_shape = slide.shapes.title
    except Exception:
        title_shape = None
    if title_shape is None or not getattr(title_shape, "has_text_frame", False):
        raise TitleEditError("no_title_placeholder", "该页没有标准标题占位符")

    old_title = _first_text(title_shape)
    _apply_title_text(title_shape, title_text)
    presentation.save(str(target_path))
    return old_title


def _insert_before_extlst(parent, element) -> None:
    from pptx.oxml.ns import qn

    ext_lst = parent.find(qn("p:extLst"))
    if ext_lst is not None:
        ext_lst.addprevious(element)
    else:
        parent.append(element)


def _max_shape_id(element) -> int:
    from pptx.oxml.ns import qn

    ids = [
        int(node.get("id"))
        for node in element.iter(qn("p:cNvPr"))
        if (node.get("id") or "").isdigit()
    ]
    return max(ids, default=1)


def _sanitize_copied_placeholder(element) -> None:
    """Drop template-only extension links and reject shapes with external parts."""
    from pptx.oxml.ns import qn

    for node in list(element.iter(qn("p:custDataLst"))):
        node.getparent().remove(node)
    relationship_ns = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    for node in element.iter():
        for attr in node.attrib:
            if attr.startswith("{" + relationship_ns + "}"):
                raise TitleEditError(
                    "template_title_unsupported",
                    "该标准模板的标题含有图片或链接，暂不支持作为标题样式",
                )


def _ensure_explicit_geometry(element, template_shape) -> None:
    """Bake inherited placeholder geometry into the copied slide shape."""
    from lxml import etree
    from pptx.oxml.ns import qn

    left = getattr(template_shape, "left", None)
    top = getattr(template_shape, "top", None)
    width = getattr(template_shape, "width", None)
    height = getattr(template_shape, "height", None)
    if None in (left, top, width, height):
        return
    sp_pr = element.find(qn("p:spPr"))
    if sp_pr is None:
        return
    xfrm = sp_pr.find(qn("a:xfrm"))
    if xfrm is None:
        xfrm = etree.Element(qn("a:xfrm"))
        sp_pr.insert(0, xfrm)
    off = xfrm.find(qn("a:off"))
    if off is None:
        off = etree.SubElement(xfrm, qn("a:off"))
    ext = xfrm.find(qn("a:ext"))
    if ext is None:
        ext = etree.SubElement(xfrm, qn("a:ext"))
    off.set("x", str(int(left)))
    off.set("y", str(int(top)))
    ext.set("cx", str(int(width)))
    ext.set("cy", str(int(height)))


def _placeholder_idx(shape) -> int | None:
    try:
        if not getattr(shape, "is_placeholder", False):
            return None
        return int(shape.placeholder_format.idx)
    except Exception:
        return None


def _find_layout_title_placeholder(layout):
    for shape in layout.shapes:
        if _placeholder_idx(shape) == 0:
            return shape
    return None


def _shape_rect(shape):
    try:
        left = float(shape.left or 0)
        top = float(shape.top or 0)
        width = float(shape.width or 0)
        height = float(shape.height or 0)
    except Exception:
        return None
    return (left, top, left + width, top + height)


def _overlap_ratio(first, second) -> float:
    if first is None or second is None:
        return 0.0
    width = max(0.0, min(first[2], second[2]) - max(first[0], second[0]))
    height = max(0.0, min(first[3], second[3]) - max(first[1], second[1]))
    intersection = width * height
    first_area = max(0.0, first[2] - first[0]) * max(0.0, first[3] - first[1])
    second_area = max(0.0, second[2] - second[0]) * max(0.0, second[3] - second[1])
    smallest = min(first_area, second_area)
    return intersection / smallest if smallest > 0 else 0.0


def _remove_template_title_obstacles(slide, presentation, template_title) -> list[str]:
    """Remove top-level old-title candidates before adding a template title.

    The old title may be a plain text box, a styled auto-shape, or a text box
    under the template's target rectangle. Group children are never removed:
    they are usually body content and have misleading inherited geometry.
    """
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    slide_width = float(presentation.slide_width or 0) or 1.0
    slide_height = float(presentation.slide_height or 0) or 1.0
    top_shapes = []
    for shape in slide.shapes:
        try:
            if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
                continue
        except Exception:
            pass
        if not getattr(shape, "has_text_frame", False):
            continue
        if getattr(shape, "has_table", False) or getattr(shape, "has_chart", False):
            continue
        if getattr(shape, "is_placeholder", False):
            continue
        top_shapes.append(shape)

    selected = []
    template_rect = _shape_rect(template_title)
    top_tolerance = 0.0
    if template_rect is not None:
        top_tolerance = max(
            (template_rect[3] - template_rect[1]) * 0.25,
            slide_height * 0.03,
        )
    for shape in top_shapes:
        rect = _shape_rect(shape)
        if (
            template_rect is not None
            and rect is not None
            and abs(rect[1] - template_rect[1]) <= top_tolerance
            and _overlap_ratio(rect, template_rect) >= 0.35
        ):
            selected.append(shape)
    candidates = _candidates(
        top_shapes, "slide", slide_width, slide_height, skip_placeholders=False,
    )
    if candidates:
        best = max(candidates, key=lambda candidate: candidate.score)
        if best.shape is not None and all(best.shape is not shape for shape in selected):
            selected.append(best.shape)

    removed: list[str] = []
    for shape in selected:
        text = _first_text(shape)
        element = getattr(shape, "_element", None)
        if element is not None and element.getparent() is not None:
            element.getparent().remove(element)
        if text:
            removed.append(text)
    return removed


def _normalized_title_text(value: str) -> str:
    return _WHITESPACE_RE.sub(" ", value or "").strip()


def _remove_title_shapes_by_text(slide, remove_title: str) -> list[str]:
    """Remove one unambiguous old title whose text matches, preserving unrelated body text."""
    from pptx.enum.shapes import MSO_SHAPE_TYPE

    expected = _normalized_title_text(remove_title)
    if not expected:
        raise TitleEditError("empty_current_title", "请填写当前页面上的标题")

    def match_kind(shape) -> str:
        if not getattr(shape, "has_text_frame", False):
            return ""
        if getattr(shape, "has_table", False) or getattr(shape, "has_chart", False):
            return ""
        if expected == _normalized_title_text(shape.text_frame.text):
            return "full"
        if expected == _normalized_title_text(_first_text(shape)):
            return "paragraph"
        return ""

    def walk(shapes, ancestors=()):
        for shape in list(shapes):
            try:
                is_group = shape.shape_type == MSO_SHAPE_TYPE.GROUP
            except Exception:
                is_group = False
            if is_group:
                yield from walk(shape.shapes, ancestors + (shape,))
            else:
                yield shape, ancestors

    title_shape = slide.shapes.title
    title_text = (
        _normalized_title_text(title_shape.text_frame.text)
        if title_shape is not None and getattr(title_shape, "has_text_frame", False)
        else ""
    )
    matched: list[tuple[object, tuple, str]] = []
    if title_shape is not None and title_text:
        title_kind = match_kind(title_shape)
        if title_kind:
            matched.append((title_shape, (), title_kind))
    for shape, ancestors in walk(slide.shapes):
        if title_shape is not None and shape._element is title_shape._element:
            continue
        if getattr(shape, "is_placeholder", False):
            continue
        kind = match_kind(shape)
        if kind:
            matched.append((shape, ancestors, kind))
    if not matched:
        for container in (slide.slide_layout.shapes, slide.slide_layout.slide_master.shapes):
            for shape, ancestors in walk(container):
                if getattr(shape, "is_placeholder", False):
                    continue
                kind = match_kind(shape)
                if kind:
                    matched.append((shape, ancestors, kind))
    if not matched:
        raise TitleEditError(
            "current_title_not_found",
            "页面上没有与填写的当前标题完全相同的文字，未做修改，请重新核对",
        )
    if len(matched) > 1:
        raise TitleEditError(
            "current_title_ambiguous",
            "找到多个文字相同的标题文本，无法确定要删除哪一个，未做修改；请改用标准模板重做整页",
        )

    shape, ancestors, kind = matched[0]
    removed_text = _first_text(shape) or expected
    remove_shape = kind == "full" or shape is title_shape
    if not remove_shape:
        # A mixed text box may contain the title as its first paragraph and
        # unrelated body text below it. Remove only the matching paragraph.
        paragraphs = list(shape.text_frame.paragraphs)
        for paragraph in paragraphs:
            if _normalized_title_text(_paragraph_text(paragraph)) != expected:
                continue
            paragraph._p.getparent().remove(paragraph._p)
            break
        remove_shape = not _normalized_title_text(shape.text_frame.text)
    if remove_shape:
        shape._element.getparent().remove(shape._element)
        for ancestor in reversed(ancestors):
            try:
                if len(list(ancestor.shapes)) == 0 and ancestor._element.getparent() is not None:
                    ancestor._element.getparent().remove(ancestor._element)
            except Exception:
                pass

    if title_shape is not None and not title_text:
        title_shape._element.getparent().remove(title_shape._element)
    if slide.shapes.title is not None:
        raise TitleEditError("has_title_placeholder", "该页还有未匹配的标准标题占位符，请核对当前标题")
    return [removed_text]


def apply_template_title(
    source_path: Path,
    template_path: Path,
    target_path: Path,
    new_title: str,
    remove_title: str | None = None,
) -> dict[str, str]:
    """Add a title placeholder from a standard template after removing the old title.

    The chosen template contributes a real slide-level title placeholder and
    its layout-level placeholder defaults. Everything else on the source slide
    is kept. Without ``remove_title`` a real slide-level title placeholder is
    replaced directly; only when no title placeholder exists is the old title
    guessed heuristically. When ``remove_title`` is supplied, only top-level
    shapes whose full text matches it exactly are removed. The preview lets the
    user verify the visual result.
    """
    from pptx import Presentation
    from pptx.oxml.ns import qn

    title_text = _clean_title(new_title)
    if not title_text:
        raise TitleEditError("empty_title", "标题不能为空")
    if len(title_text) > MAX_TITLE_LENGTH:
        raise TitleEditError("title_too_long", f"标题不能超过 {MAX_TITLE_LENGTH} 个字符")
    if source_path.resolve() == target_path.resolve():
        raise ValueError("apply_template_title 必须写入新文件，不能覆盖源文件")

    try:
        presentation = Presentation(str(source_path))
    except Exception as exc:
        raise TitleEditError("source_unavailable", "无法读取当前版本的 PPT 源文件") from exc
    if len(presentation.slides) != 1:
        raise TitleEditError("not_single_slide", "仅单页 PPT 支持标题联动")
    slide = presentation.slides[0]

    try:
        template_presentation = Presentation(str(template_path))
    except Exception as exc:
        raise TitleEditError("template_unreadable", "无法读取该标准模板") from exc
    if len(template_presentation.slides) != 1:
        raise TitleEditError("template_not_single_slide", "该标准模板不是单页模板")
    template_slide = template_presentation.slides[0]
    template_title = template_slide.shapes.title
    if template_title is None or not getattr(template_title, "has_text_frame", False):
        raise TitleEditError("template_no_title_placeholder", "该标准模板没有可用的标题占位符")

    existing_title = slide.shapes.title
    if remove_title is not None:
        removed_titles = _remove_title_shapes_by_text(slide, remove_title)
    elif existing_title is not None and getattr(existing_title, "has_text_frame", False):
        # With only one target title supplied, the real slide-level title
        # placeholder is the source of truth. Remove the whole old placeholder
        # and let the chosen template supply its replacement styling.
        removed_titles = [_first_text(existing_title)] if _first_text(existing_title) else []
        existing_title._element.getparent().remove(existing_title._element)
    else:
        removed_titles = _remove_template_title_obstacles(slide, presentation, template_title)
    old_title = removed_titles[0] if removed_titles else ""

    slide_title_el = copy.deepcopy(template_title._element)
    _sanitize_copied_placeholder(slide_title_el)
    _ensure_explicit_geometry(slide_title_el, template_title)
    slide_tree = slide.shapes._spTree
    shape_id = next(slide_title_el.iter(qn("p:cNvPr")))
    shape_id.set("id", str(_max_shape_id(slide_tree) + 1))
    _insert_before_extlst(slide_tree, slide_title_el)

    template_layout_title = _find_layout_title_placeholder(template_slide.slide_layout)
    if template_layout_title is not None:
        layout_el = copy.deepcopy(template_layout_title._element)
        _sanitize_copied_placeholder(layout_el)
        target_layout = slide.slide_layout
        layout_tree = target_layout.shapes._spTree
        for shape in list(target_layout.shapes):
            if _placeholder_idx(shape) == 0:
                shape._element.getparent().remove(shape._element)
        layout_id = next(layout_el.iter(qn("p:cNvPr")))
        layout_id.set("id", str(_max_shape_id(layout_tree) + 1))
        _insert_before_extlst(layout_tree, layout_el)

    inserted_title = slide.shapes.title
    if inserted_title is None:
        raise TitleEditError("template_title_unsupported", "无法从该标准模板插入标题占位符")
    _apply_title_text(inserted_title, title_text)
    presentation.save(str(target_path))
    return {"old_title": old_title, "removed_title": old_title}


__all__ = [
    "extract_pptx_titles",
    "replace_pptx_title",
    "apply_template_title",
    "TitleEditError",
]
