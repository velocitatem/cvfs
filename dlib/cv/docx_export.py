from __future__ import annotations

from collections import defaultdict
from io import BytesIO

from docx import Document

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
    desired_paths = [
        b.get("path")
        for b in structured_blocks
        if isinstance(b, dict) and b.get("path") in path_map
    ]
    desired_paths = [path for path in desired_paths if isinstance(path, str)]

    # Apply text replacements first (indices stay stable)
    for path, new_text in patched.items():
        idx = path_map.get(path)
        if idx is None:
            continue
        para = doc.paragraphs[idx]
        if para.text.strip() != new_text:
            _replace_para_text(para, new_text)

    # Reorder and remove paragraph blocks to mirror structured block order.
    paragraph_elements = {
        path: doc.paragraphs[idx]._element for path, idx in path_map.items()
    }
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
