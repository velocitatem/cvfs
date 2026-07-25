from __future__ import annotations

from collections import defaultdict
from copy import deepcopy
from io import BytesIO

from docx import Document
from docx.text.paragraph import Paragraph

from .parser import _detect_block_type


def _path_to_para_map(doc: Document) -> dict[str, int]:
    counters: defaultdict[str, int] = defaultdict(int)
    result: dict[str, int] = {}
    for idx, para in enumerate(doc.paragraphs):
        if not para.text.strip():
            continue
        block_type = _detect_block_type(getattr(para.style, "name", None), para)
        counters[block_type] += 1
        result[f"{block_type}[{counters[block_type]}]"] = idx
    return result


def _replace_para_text(para, new_text: str) -> None:
    """Replace paragraph text preserving the first run's character formatting."""
    if not para.runs:
        para.add_run(new_text)
        return
    first = para.runs[0]
    for run in para.runs[1:]:
        run.text = ""
    first.text = new_text


def _new_paragraph_element(doc: Document, path_map: dict[str, int], block_type: str, text: str):
    """Build a paragraph element for a block that has no counterpart in the original DOCX,
    cloning the formatting/style/list-numbering of an existing paragraph of the same type
    so a freshly inserted bullet or line looks native rather than plain."""
    template_idx = next(
        (idx for path, idx in path_map.items() if path.split("[")[0] == block_type), None
    )
    if template_idx is None:
        template_idx = next(
            (idx for path, idx in path_map.items() if path.split("[")[0] == "text"), None
        )
    if template_idx is not None:
        template_para = doc.paragraphs[template_idx]
        new_para = Paragraph(deepcopy(template_para._element), template_para._parent)
    else:
        new_para = doc.add_paragraph()
        doc._body._element.remove(new_para._element)
    _replace_para_text(new_para, text)
    return new_para._element


def generate_patched_docx(
    original_bytes: bytes, structured_blocks: list[dict]
) -> bytes:
    """Return DOCX bytes with text patches from structured_blocks applied.

    Compares each block's text against the original paragraph and replaces it
    when different. Blocks absent from structured_blocks are removed.
    """
    if not structured_blocks:
        return original_bytes

    doc = Document(BytesIO(original_bytes))
    path_map = _path_to_para_map(doc)

    patched = {
        b.get("path"): b.get("text", "")
        for b in structured_blocks
        if isinstance(b, dict) and b.get("path")
    }

    # Apply text replacements first (indices stay stable)
    for path, new_text in patched.items():
        idx = path_map.get(path)
        if idx is None:
            continue
        para = doc.paragraphs[idx]
        if para.text.strip() != new_text:
            _replace_para_text(para, new_text)

    paragraph_elements = {
        path: doc.paragraphs[idx]._element for path, idx in path_map.items()
    }

    # Blocks with no counterpart in the original DOCX are newly inserted lines -
    # build a paragraph element for each so they render in the exported file.
    for block in structured_blocks:
        if not isinstance(block, dict):
            continue
        path = block.get("path")
        if not path or path in paragraph_elements:
            continue
        paragraph_elements[path] = _new_paragraph_element(
            doc, path_map, block.get("block_type", "text"), block.get("text", "")
        )

    desired_paths = [
        b.get("path")
        for b in structured_blocks
        if isinstance(b, dict) and b.get("path") in paragraph_elements
    ]
    desired_paths = [path for path in desired_paths if isinstance(path, str)]

    # Reorder and remove paragraph blocks to mirror structured block order.
    current_paths = [path for path, _ in sorted(path_map.items(), key=lambda kv: kv[1])]
    kept_paths = [path for path in desired_paths if path in paragraph_elements]

    body = doc._body._element
    children = list(body)
    tracked_elements = [
        paragraph_elements[path]
        for path in current_paths
        if paragraph_elements[path] in children
    ]

    if tracked_elements:
        first_index = min(children.index(elem) for elem in tracked_elements)
    else:
        first_index = len(children)

    for elem in tracked_elements:
        if elem.getparent() is body:
            body.remove(elem)

    insert_index = first_index
    for path in kept_paths:
        elem = paragraph_elements.get(path)
        if elem is None:
            continue
        body.insert(insert_index, elem)
        insert_index += 1

    out = BytesIO()
    doc.save(out)
    return out.getvalue()
