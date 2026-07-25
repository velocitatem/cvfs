from __future__ import annotations

from copy import deepcopy

from .schema import PatchOperation, PatchPayload, StructuredBlock, StructuredDocument


def _new_block_path(blocks: list[StructuredBlock], block_type: str) -> str:
    """Next free '{block_type}[n]' path, following the same numbering scheme the parser uses."""
    existing = {block.path for block in blocks}
    n = sum(1 for block in blocks if block.block_type == block_type) + 1
    path = f"{block_type}[{n}]"
    while path in existing:
        n += 1
        path = f"{block_type}[{n}]"
    return path


def apply_patchset(
    document: StructuredDocument, patches: list[PatchPayload]
) -> StructuredDocument:
    working = StructuredDocument.model_validate(deepcopy(document.model_dump()))
    for patch in patches:
        if patch.operation == PatchOperation.INSERT_BLOCK:
            metadata = patch.metadata or {}
            block_type = metadata.get("block_type", "text")
            new_block = StructuredBlock(
                path=_new_block_path(working.blocks, block_type),
                block_type=block_type,
                text=patch.new_value or "",
                keywords=list(metadata.get("keywords", [])),
            )
            anchor_index = next(
                (i for i, b in enumerate(working.blocks) if b.path == patch.target_path),
                None,
            )
            if anchor_index is None:
                working.blocks.append(new_block)
            else:
                insert_at = anchor_index + (1 if metadata.get("position", "after") == "after" else 0)
                working.blocks.insert(insert_at, new_block)
            continue
        block = working.get_block(patch.target_path)
        if not block:
            continue
        if patch.operation == PatchOperation.REPLACE_TEXT:
            block.metadata["previous_text"] = block.text
            if patch.new_value:
                block.text = patch.new_value
        elif patch.operation == PatchOperation.REMOVE_BLOCK:
            working.blocks = [
                candidate
                for candidate in working.blocks
                if candidate.path != patch.target_path
            ]
        elif patch.operation == PatchOperation.REORDER_SECTION:
            target_index = (
                patch.metadata.get("target_index") if patch.metadata else None
            )
            if target_index is None:
                continue
            to_move = next(
                (
                    candidate
                    for candidate in working.blocks
                    if candidate.path == patch.target_path
                ),
                None,
            )
            if not to_move:
                continue
            working.blocks = [
                candidate
                for candidate in working.blocks
                if candidate.path != patch.target_path
            ]
            working.blocks.insert(int(target_index), to_move)
        elif patch.operation == PatchOperation.BOOST_KEYWORD and patch.new_value:
            if patch.new_value not in block.keywords:
                block.keywords.insert(0, patch.new_value)
        elif patch.operation == PatchOperation.SUPPRESS_BLOCK:
            block.metadata["suppressed"] = True
    return working
