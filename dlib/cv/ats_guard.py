from __future__ import annotations

from collections.abc import Mapping
from typing import Iterable

from .schema import PatchPayload, PatchOperation, StructuredDocument


class PatchValidationError(ValueError):
    pass


def validate_patchset(
    document: StructuredDocument,
    patches: Iterable[PatchPayload],
    *,
    max_growth_ratio: float = 1.45,
    baseline_lengths: Mapping[str, int] | None = None,
) -> None:
    patch_list = list(patches)
    block_map = {block.path: block for block in document.blocks}
    baseline_lengths = baseline_lengths or {}
    for patch in patch_list:
        if patch.operation == PatchOperation.INSERT_BLOCK:
            if patch.target_path and patch.target_path not in block_map:
                raise PatchValidationError(
                    f"Target path {patch.target_path} does not exist in base document"
                )
            if not patch.new_value or not patch.new_value.strip():
                raise PatchValidationError("insert_block requires new_value")
            block_type = (patch.metadata or {}).get("block_type")
            if block_type not in {"heading", "summary", "bullet", "skills", "table", "meta", "text"}:
                raise PatchValidationError(
                    "insert_block requires metadata.block_type to be a valid block type"
                )
            continue
        block = block_map.get(patch.target_path)
        if not block:
            raise PatchValidationError(
                f"Target path {patch.target_path} does not exist in base document"
            )
        if patch.operation == PatchOperation.REPLACE_TEXT:
            if not patch.new_value:
                raise PatchValidationError("replace_text requires new_value")
            baseline = max(
                len(block.text.strip()),
                int(baseline_lengths.get(patch.target_path, 0) or 0),
            ) or 1
            if len(patch.new_value.strip()) / baseline > max_growth_ratio:
                raise PatchValidationError("Patch grows text beyond ATS safe threshold")
        if patch.operation == PatchOperation.REORDER_SECTION:
            target_index = (
                patch.metadata.get("target_index") if patch.metadata else None
            )
            if not isinstance(target_index, int):
                raise PatchValidationError(
                    "reorder_section requires integer metadata.target_index"
                )
            if target_index < 0 or target_index >= len(document.blocks):
                raise PatchValidationError(
                    "reorder_section target_index is outside block range"
                )
        if (
            patch.operation
            in {PatchOperation.REMOVE_BLOCK, PatchOperation.SUPPRESS_BLOCK}
            and block.block_type == "heading"
        ):
            raise PatchValidationError(
                "Headings cannot be removed without manual confirmation"
            )
