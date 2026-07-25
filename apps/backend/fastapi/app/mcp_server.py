"""MCP server exposing CV/branch/submission management as tools for external agents
(Claude, ChatGPT, or any MCP-compatible client). Mounted into the FastAPI app at
/mcp so it shares the same process, DB engine, and object storage client as the
REST API - no extra container or connection pool.

Every tool below is a thin wrapper around the same app.services functions the
REST routes use, scoped to a single fixed owner (MCP_OWNER_ID, "dev-user" by
default - the same id the disabled-auth REST API falls back to). This is a
personal single-tenant integration, not a multi-user one: whoever holds the
MCP_API_KEY gets full read/write access to that owner's CVs.

Service functions are imported with an `svc_` prefix - several tool names below
(create_branch, list_submissions, ...) intentionally match the service function
they wrap for a clean external API, and an unaliased import would get shadowed
by the tool's own module-level definition of the same name.
"""

from __future__ import annotations

import base64
import json
import secrets
from io import BytesIO
from typing import Any, Literal

from fastapi import UploadFile
from mcp.server.fastmcp import FastMCP
from mcp.server.transport_security import TransportSecuritySettings
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.datastructures import Headers

from app.core.config import get_settings
from app.db.session import AsyncSessionLocal
from app.models import CvDocument, CvVersion, SubmissionStatus
from app.services.documents import (
    create_document as svc_create_document,
    delete_document as svc_delete_document,
    get_document as svc_get_document,
    list_documents as svc_list_documents,
)
from app.services.publication import publish_version as svc_publish_version
from app.services.storage import storage_client
from app.services.submissions import (
    create_submission as svc_create_submission,
    get_submission as svc_get_submission,
    list_submissions as svc_list_submissions,
    request_ai_suggestions as svc_request_ai_suggestions,
    update_submission_status as svc_update_submission_status,
    update_suggestion as svc_update_suggestion,
)
from app.services.versions import (
    append_patches_to_version as svc_append_patches_to_version,
    create_branch as svc_create_branch,
    delete_version as svc_delete_version,
    upload_docx_to_version as svc_upload_docx_to_version,
)
from dlib.cv import PatchPayload, StructuredBlock, docx_bytes_to_pdf, generate_patched_docx

DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

mcp: FastMCP = FastMCP(
    name="resume-branches",
    instructions=(
        "Manage a person's CVs as a tree of branches, like git for resumes. "
        "Workflow: list_cvs to see documents -> get_cv for a document's branches -> "
        "get_branch_fields to read a branch's editable content (each field has a "
        "target_path) -> edit_branch_fields to change fields in place, or "
        "create_branch to fork a variant without touching the original. "
        "Use create_submission + request_ai_tailoring_suggestions to tailor a branch "
        "for a specific job, and publish_cv to get a public shareable link. Call "
        "describe_schema first if the block_type or patch operation vocabulary is unclear."
    ),
    stateless_http=True,
    # FastMCP's DNS-rebinding Host-header allowlist defaults to localhost only,
    # which would reject every request once this sits behind Traefik on a real
    # domain. McpAuthMiddleware's bearer-token check is the actual access
    # control for this endpoint, so the redundant host check is disabled here.
    transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
)


def _owner_id() -> str:
    return get_settings().mcp_owner_id


def _upload_from_bytes(data: bytes, filename: str, content_type: str = DOCX_MIME) -> UploadFile:
    return UploadFile(file=BytesIO(data), filename=filename, headers=Headers({"content-type": content_type}))


async def _get_owned_version(session: AsyncSession, version_id: str) -> CvVersion | None:
    stmt = (
        select(CvVersion)
        .join(CvVersion.document)
        .where(CvVersion.id == version_id, CvDocument.owner_id == _owner_id())
    )
    return (await session.execute(stmt)).scalars().one_or_none()


def _branch_summary(version: CvVersion) -> dict[str, Any]:
    return {
        "id": version.id,
        "document_id": version.document_id,
        "branch_name": version.branch_name,
        "version_label": version.version_label,
        "parent_version_id": version.parent_version_id,
        "field_count": len(version.structured_blocks or []),
        "patch_count": len(version.patches or []),
        "public_urls": [
            f"{get_settings().public_base_url.rstrip('/')}/cv/{asset.slug}"
            for asset in (version.public_assets or [])
        ],
        "created_at": version.created_at.isoformat(),
        "updated_at": version.updated_at.isoformat(),
    }


def _branch_fields(version: CvVersion) -> list[dict[str, Any]]:
    return [
        StructuredBlock.model_validate(block).model_dump()
        for block in (version.structured_blocks or [])
    ]


@mcp.tool()
async def describe_schema() -> dict[str, Any]:
    """Explain the block types and patch operations used to edit a CV branch's fields.

    Call this once up front if you're unsure what target_path, block_type, or
    operation values mean before calling edit_branch_fields or create_branch.
    """
    return {
        "block_types": {
            "heading": "Section title (e.g. a name or section header). Cannot be removed or suppressed.",
            "summary": "Free-text summary/objective paragraph.",
            "bullet": "A single bullet point, e.g. under an experience entry.",
            "table": "A cell of text pulled from a DOCX table.",
            "meta": "Contact info / metadata line.",
            "text": "Any other plain paragraph.",
        },
        "target_path_format": (
            "'{block_type}[{n}]' for the nth block of that type in document order, e.g. "
            "'bullet[3]' or 'summary[1]'. Table cells append '.{row}-{cell}', e.g. 'table[2].0-1'. "
            "Get the exact paths for a branch from get_branch_fields."
        ),
        "patch_operations": {
            "replace_text": "Set new text for a field. Requires new_value. Growth is capped at "
            "1.45x the original field's length to stay ATS-safe.",
            "remove_block": "Delete a non-heading field entirely.",
            "suppress_block": "Hide a non-heading field without deleting it (reversible).",
            "boost_keyword": "Prepend new_value to the field's keyword list (does not change text).",
            "reorder_section": "Move a field to a new position. Requires "
            "metadata={'target_index': N} (0-based).",
            "insert_block": "Add a brand new field, e.g. a new bullet point. Requires new_value "
            "(the text) and metadata={'block_type': ...}. target_path is optional and names an "
            "existing field to insert next to - with metadata={'position': 'before'|'after'} "
            "(defaults to 'after'); omit target_path to append at the end of the document.",
        },
    }


@mcp.tool()
async def list_cvs() -> list[dict[str, Any]]:
    """List every CV document owned by this account, with a summary of each branch."""
    async with AsyncSessionLocal() as session:
        documents = await svc_list_documents(session, owner_id=_owner_id())
        return [
            {
                "id": doc.id,
                "title": doc.title,
                "description": doc.description,
                "root_version_id": doc.root_version_id,
                "branches": [_branch_summary(v) for v in doc.versions],
            }
            for doc in documents
        ]


@mcp.tool()
async def get_cv(document_id: str) -> dict[str, Any]:
    """Get one CV document and a summary of all its branches (no field text - use
    get_branch_fields for that)."""
    async with AsyncSessionLocal() as session:
        doc = await svc_get_document(session, owner_id=_owner_id(), document_id=document_id)
        if not doc:
            raise ValueError(f"CV document {document_id} not found")
        return {
            "id": doc.id,
            "title": doc.title,
            "description": doc.description,
            "root_version_id": doc.root_version_id,
            "branches": [_branch_summary(v) for v in doc.versions],
        }


@mcp.tool()
async def create_cv(
    title: str, docx_base64: str, description: str | None = None, filename: str = "resume.docx"
) -> dict[str, Any]:
    """Create a new CV document by uploading a base64-encoded DOCX file. Seeds a
    'root' branch parsed into editable fields."""
    async with AsyncSessionLocal() as session:
        upload = _upload_from_bytes(base64.b64decode(docx_base64), filename)
        doc = await svc_create_document(
            session, owner_id=_owner_id(), title=title, description=description, upload=upload
        )
        root = next((v for v in doc.versions if v.id == doc.root_version_id), doc.versions[0])
        return {
            "id": doc.id,
            "title": doc.title,
            "root_version_id": doc.root_version_id,
            "fields": _branch_fields(root),
        }


@mcp.tool()
async def delete_cv(document_id: str) -> dict[str, bool]:
    """Permanently delete a CV document and every branch under it."""
    async with AsyncSessionLocal() as session:
        deleted = await svc_delete_document(session, owner_id=_owner_id(), document_id=document_id)
        return {"deleted": deleted}


@mcp.tool()
async def get_branch_fields(version_id: str) -> list[dict[str, Any]]:
    """Read every editable field (block) of a branch: its target_path, block_type,
    current text, keywords, and metadata. Call this before editing so you know the
    exact target_path values to pass to edit_branch_fields."""
    async with AsyncSessionLocal() as session:
        version = await _get_owned_version(session, version_id)
        if not version:
            raise ValueError(f"Branch {version_id} not found")
        return _branch_fields(version)


@mcp.tool()
async def create_branch(
    parent_version_id: str,
    branch_name: str,
    version_label: str | None = None,
    patches: list[PatchPayload] | None = None,
) -> dict[str, Any]:
    """Fork a new branch from an existing one, optionally applying field edits
    immediately. Leaves the parent branch untouched - use this to make a
    role-specific variant of a CV without losing the original. See
    describe_schema for patch operation semantics."""
    async with AsyncSessionLocal() as session:
        version = await svc_create_branch(
            session,
            owner_id=_owner_id(),
            parent_version_id=parent_version_id,
            branch_name=branch_name,
            version_label=version_label,
            patches=[p.model_dump(mode="json") for p in (patches or [])],
        )
        if not version:
            raise ValueError(f"Parent branch {parent_version_id} not found")
        return _branch_summary(version)


@mcp.tool()
async def edit_branch_fields(version_id: str, patches: list[PatchPayload]) -> dict[str, Any]:
    """Apply one or more field edits to an existing branch in place. Each patch
    needs target_path (from get_branch_fields) and an operation - see
    describe_schema for the operation vocabulary and target_path format."""
    async with AsyncSessionLocal() as session:
        version = await svc_append_patches_to_version(
            session,
            owner_id=_owner_id(),
            version_id=version_id,
            patches=[p.model_dump(mode="json") for p in patches],
        )
        if not version:
            raise ValueError(f"Branch {version_id} not found")
        return _branch_summary(version)


@mcp.tool()
async def delete_branch(version_id: str) -> dict[str, str]:
    """Delete a non-root branch. Fails if the branch has child branches or is the
    document's root branch - delete children first."""
    async with AsyncSessionLocal() as session:
        result = await svc_delete_version(session, owner_id=_owner_id(), version_id=version_id)
        if result is False:
            raise ValueError(f"Branch {version_id} not found")
        if result == "root":
            raise ValueError("Cannot delete a document's root branch")
        if result == "has_children":
            raise ValueError("Delete this branch's children first")
        return {"status": "deleted"}


@mcp.tool()
async def replace_branch_source_docx(
    version_id: str, docx_base64: str, filename: str = "resume.docx"
) -> dict[str, Any]:
    """Replace a branch's underlying DOCX with a newly uploaded one, re-parsing it
    into fields and recording the diff against the previous fields as patches."""
    async with AsyncSessionLocal() as session:
        upload = _upload_from_bytes(base64.b64decode(docx_base64), filename)
        version = await svc_upload_docx_to_version(
            session, owner_id=_owner_id(), version_id=version_id, upload=upload
        )
        if not version:
            raise ValueError(f"Branch {version_id} not found")
        return _branch_summary(version)


@mcp.tool()
async def download_cv_docx(version_id: str) -> dict[str, str]:
    """Download a branch as a base64-encoded DOCX file with all field edits applied."""
    async with AsyncSessionLocal() as session:
        version = await _get_owned_version(session, version_id)
        if not version or not version.artifact_docx_key:
            raise ValueError(f"Branch {version_id} has no artifact")
        original = storage_client.download_bytes(key=version.artifact_docx_key)
        patched = generate_patched_docx(original, version.structured_blocks or [])
        return {"filename": f"{version.branch_name}.docx", "docx_base64": base64.b64encode(patched).decode()}


@mcp.tool()
async def preview_cv_pdf(version_id: str) -> dict[str, str]:
    """Render a branch as a base64-encoded PDF with all field edits applied."""
    async with AsyncSessionLocal() as session:
        version = await _get_owned_version(session, version_id)
        if not version or not version.artifact_docx_key:
            raise ValueError(f"Branch {version_id} has no artifact")
        original = storage_client.download_bytes(key=version.artifact_docx_key)
        patched = generate_patched_docx(original, version.structured_blocks or [])
        pdf = docx_bytes_to_pdf(patched)
        return {"filename": f"{version.branch_name}.pdf", "pdf_base64": base64.b64encode(pdf).decode()}


@mcp.tool()
async def create_submission(
    version_id: str,
    company_name: str,
    role_title: str,
    job_url: str | None = None,
    job_description: str | None = None,
) -> dict[str, Any]:
    """Track a job application: pins a branch to a company/role so it can be
    tailored and its status followed through to publish."""
    async with AsyncSessionLocal() as session:
        submission = await svc_create_submission(
            session,
            owner_id=_owner_id(),
            version_id=version_id,
            company_name=company_name,
            role_title=role_title,
            job_url=job_url,
            job_description=job_description,
        )
        if not submission:
            raise ValueError(f"Branch {version_id} not found")
        return {
            "id": submission.id,
            "version_id": submission.version_id,
            "company_name": submission.company_name,
            "role_title": submission.role_title,
            "status": submission.status.value,
        }


@mcp.tool()
async def list_submissions(version_id: str | None = None) -> list[dict[str, Any]]:
    """List job-application submissions, optionally filtered to one branch."""
    async with AsyncSessionLocal() as session:
        items = await svc_list_submissions(session, owner_id=_owner_id(), version_id=version_id)
        return [
            {
                "id": s.id,
                "version_id": s.version_id,
                "company_name": s.company_name,
                "role_title": s.role_title,
                "status": s.status.value,
            }
            for s in items
        ]


@mcp.tool()
async def get_submission(submission_id: str) -> dict[str, Any]:
    """Get a submission's details, including any pending AI tailoring suggestions."""
    async with AsyncSessionLocal() as session:
        submission = await svc_get_submission(session, owner_id=_owner_id(), submission_id=submission_id)
        if not submission:
            raise ValueError(f"Submission {submission_id} not found")
        return {
            "id": submission.id,
            "version_id": submission.version_id,
            "company_name": submission.company_name,
            "role_title": submission.role_title,
            "job_url": submission.job_url,
            "status": submission.status.value,
            "suggestions": [
                {
                    "id": s.id,
                    "target_path": s.target_path,
                    "operation": s.operation,
                    "proposed_text": s.proposed_text,
                    "rationale": s.rationale,
                    "accepted": s.accepted,
                }
                for s in submission.suggestions
            ],
        }


@mcp.tool()
async def update_submission_status(
    submission_id: str,
    status: Literal["draft", "tailoring", "pending_review", "published", "archived"],
) -> dict[str, str]:
    """Move a submission through its lifecycle (draft -> tailoring -> pending_review -> published/archived)."""
    async with AsyncSessionLocal() as session:
        submission = await svc_update_submission_status(
            session, owner_id=_owner_id(), submission_id=submission_id, status=SubmissionStatus(status)
        )
        if not submission:
            raise ValueError(f"Submission {submission_id} not found")
        return {"id": submission.id, "status": submission.status.value}


@mcp.tool()
async def request_ai_tailoring_suggestions(
    submission_id: str, job_description: str, focus_keywords: list[str] | None = None
) -> list[dict[str, Any]]:
    """Generate field-edit suggestions tailoring a submission's branch to a job
    description. Suggestions are proposals only - review them and call
    accept_or_reject_suggestion, or apply the ones you like yourself via
    edit_branch_fields."""
    async with AsyncSessionLocal() as session:
        suggestions = await svc_request_ai_suggestions(
            session,
            owner_id=_owner_id(),
            submission_id=submission_id,
            job_description=job_description,
            focus_keywords=focus_keywords or [],
        )
        if suggestions is None:
            raise ValueError(f"Submission {submission_id} not found")
        return [
            {
                "id": s.id,
                "target_path": s.target_path,
                "operation": s.operation,
                "proposed_text": s.proposed_text,
                "rationale": s.rationale,
            }
            for s in suggestions
        ]


@mcp.tool()
async def accept_or_reject_suggestion(submission_id: str, suggestion_id: str, accepted: bool) -> dict[str, Any]:
    """Mark an AI tailoring suggestion accepted or rejected. Accepting does not
    apply it to the branch by itself - use edit_branch_fields with the
    suggestion's target_path/operation/proposed_text to actually apply it."""
    async with AsyncSessionLocal() as session:
        suggestion = await svc_update_suggestion(
            session,
            owner_id=_owner_id(),
            submission_id=submission_id,
            suggestion_id=suggestion_id,
            accepted=accepted,
        )
        if not suggestion:
            raise ValueError(f"Suggestion {suggestion_id} not found")
        return {"id": suggestion.id, "accepted": suggestion.accepted}


@mcp.tool()
async def publish_cv(
    version_id: str | None = None, submission_id: str | None = None, slug: str | None = None
) -> dict[str, Any]:
    """Publish a branch (or a submission's branch) to a public, shareable URL.
    Pass exactly one of version_id or submission_id."""
    async with AsyncSessionLocal() as session:
        asset = await svc_publish_version(
            session, owner_id=_owner_id(), version_id=version_id, submission_id=submission_id, slug=slug
        )
        if not asset:
            raise ValueError("Branch or submission not found")
        base = get_settings().public_base_url.rstrip("/")
        return {"slug": asset.slug, "url": f"{base}/cv/{asset.slug}"}


class McpAuthMiddleware:
    """Gates every request under mount_path behind a static bearer token
    (MCP_API_KEY). Kept separate from the OIDC auth used by the REST API since
    this endpoint is meant for a single trusted external agent, not per-user login."""

    def __init__(self, app, api_key: str | None = None, mount_path: str = "/mcp") -> None:
        self.app = app
        self.api_key = api_key
        self.mount_path = mount_path

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] != "http" or not scope["path"].startswith(self.mount_path):
            await self.app(scope, receive, send)
            return
        if not self.api_key:
            await self._deny(send, 503, "MCP server disabled: set MCP_API_KEY to enable it")
            return
        token = self._bearer_token(scope)
        if not token or not secrets.compare_digest(token, self.api_key):
            await self._deny(send, 401, "Unauthorized")
            return
        await self.app(scope, receive, send)

    @staticmethod
    def _bearer_token(scope) -> str:
        auth = Headers(scope=scope).get("authorization", "")
        return auth[7:].strip() if auth.lower().startswith("bearer ") else ""

    @staticmethod
    async def _deny(send, status_code: int, message: str) -> None:
        body = json.dumps({"error": message}).encode()
        await send(
            {"type": "http.response.start", "status": status_code, "headers": [(b"content-type", b"application/json")]}
        )
        await send({"type": "http.response.body", "body": body})
