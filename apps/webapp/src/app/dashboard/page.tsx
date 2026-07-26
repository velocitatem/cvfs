'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import CVTree, { versionToMarkdown } from '@/components/cv/CVTree';
import BranchTopology from '@/components/cv/BranchTopology';
import DiffViewer from '@/components/cv/DiffViewer';
import InsightsPanel from '@/components/cv/InsightsPanel';
import PDFPreview from '@/components/cv/PDFPreview';
import Link from 'next/link';
import {
    appendPatches,
    createBranch, createSubmission, deleteDocument, deleteVersion,
    Document, downloadVersionUrl,
    fetchDocuments, fetchInsights, fetchSubmissions, fetchPublicAssetAnalytics, getPublicPdfUrl,
    InsightsResult,
    IS_DEMO,
    Patch,
    publishVersion, PublicAsset, PublicAssetAnalytics,
    requestAiSuggestions,
    Submission,
    SubmissionStatus,
    StructuredBlock,
    Suggestion,
    updateSubmissionStatus,
    updateSuggestion,
    uploadDocument,
    uploadDocxToBranch,
    Version,
} from '@/libs/api';
import {
    DEMO_DOCUMENTS, DEMO_DOC_ID, DEMO_INSIGHTS, DEMO_SUBMISSIONS,
} from './demo-data';

// ── diff propagation helpers ──────────────────────────────────────────────────

function getAncestorChain(versions: Version[], versionId: string): Version[] {
    const map = new Map(versions.map(v => [v.id, v]));
    const chain: Version[] = [];
    let cur = map.get(versionId);
    while (cur) { chain.unshift(cur); cur = cur.parent_version_id ? map.get(cur.parent_version_id) : undefined; }
    return chain;
}

function computeInheritedPatches(versions: Version[], versionId: string): Patch[] {
    return getAncestorChain(versions, versionId).slice(0, -1).flatMap(v => v.patches);
}

function getDescendants(versions: Version[], versionId: string): Version[] {
    const children = versions.filter(v => v.parent_version_id === versionId);
    return children.flatMap(c => [c, ...getDescendants(versions, c.id)]);
}

// ── helpers ───────────────────────────────────────────────────────────────────

function fmt(iso: string) {
    return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

const SUBMISSION_STATUS_LABELS: Record<SubmissionStatus, string> = {
    draft: 'Draft',
    tailoring: 'Tailoring',
    pending_review: 'Passed screening',
    published: 'Submitted',
    archived: 'Closed',
};

const SUBMISSION_STATUS_OPTIONS: Array<{ value: SubmissionStatus; label: string }> = [
    { value: 'draft', label: 'Draft' },
    { value: 'tailoring', label: 'Tailoring' },
    { value: 'published', label: 'Submitted' },
    { value: 'pending_review', label: 'Passed screening' },
    { value: 'archived', label: 'Closed' },
];

function isSubmittedStatus(status: SubmissionStatus) {
    return status === 'published' || status === 'pending_review' || status === 'archived';
}

function statusBadge(status: SubmissionStatus) {
    const cls = ({
        draft: 'badge-draft', tailoring: 'badge-submitted', pending_review: 'badge-interviewing',
        published: 'badge-public', archived: 'badge-closed',
    } as Record<SubmissionStatus, string>)[status] ?? 'badge-draft';
    return <span className={`badge ${cls}`}>{SUBMISSION_STATUS_LABELS[status] ?? status.replace('_', ' ')}</span>;
}

type PendingEdit = { old_value: string; new_value: string };
type PendingInsert = { tempId: string; afterPath: string | null; block_type: string; text: string };

function titleCase(input: string) {
    return input
        .replace(/[_-]/g, ' ')
        .trim()
        .replace(/\b\w/g, char => char.toUpperCase());
}

function semanticBlockLabel(block: StructuredBlock, sectionName: string) {
    if (block.block_type === 'heading') {
        return `[Section] ${block.text}`;
    }
    if (block.block_type === 'skills') {
        return `[Skills] ${block.text.split(',').slice(0, 3).join(', ')}`;
    }
    if (block.block_type === 'bullet') {
        return `[${sectionName}] Key bullet`;
    }
    return `[${sectionName}] ${titleCase(block.block_type)}`;
}

function withPendingEdits(blocks: StructuredBlock[], pendingEdits: Map<string, PendingEdit>) {
    return blocks.map(block => {
        const pending = pendingEdits.get(block.path);
        if (!pending) return block;
        return { ...block, text: pending.new_value };
    });
}

function withPendingInserts(blocks: StructuredBlock[], pendingInserts: PendingInsert[]) {
    if (!pendingInserts.length) return blocks;
    const result = [...blocks];
    for (const insert of pendingInserts) {
        const draftBlock: StructuredBlock = {
            path: insert.tempId,
            block_type: insert.block_type,
            text: insert.text,
            keywords: [],
            metadata: {},
        };
        const anchorIndex = insert.afterPath ? result.findIndex(b => b.path === insert.afterPath) : -1;
        result.splice(anchorIndex === -1 ? result.length : anchorIndex + 1, 0, draftBlock);
    }
    return result;
}

function buildInsertPatches(pendingInserts: PendingInsert[]) {
    return pendingInserts.map(insert => ({
        target_path: insert.afterPath ?? '',
        operation: 'insert_block',
        new_value: insert.text,
        metadata: { block_type: insert.block_type, position: 'after' },
    }));
}

function applyPathOrder(blocks: StructuredBlock[], orderedPaths: string[] | null) {
    if (!orderedPaths || orderedPaths.length === 0) return blocks;
    const byPath = new Map(blocks.map(block => [block.path, block]));
    const ordered = orderedPaths
        .map(path => byPath.get(path))
        .filter((block): block is StructuredBlock => Boolean(block));
    const included = new Set(ordered.map(block => block.path));
    const rest = blocks.filter(block => !included.has(block.path));
    return [...ordered, ...rest];
}

function movePath(paths: string[], sourcePath: string, targetPath: string) {
    const fromIndex = paths.indexOf(sourcePath);
    const toIndex = paths.indexOf(targetPath);
    if (fromIndex === -1 || toIndex === -1 || fromIndex === toIndex) return paths;
    const next = [...paths];
    const [moved] = next.splice(fromIndex, 1);
    next.splice(toIndex, 0, moved);
    return next;
}

function buildReorderPatches(basePaths: string[], desiredPaths: string[]) {
    if (!basePaths.length || !desiredPaths.length) return [];
    const working = [...basePaths];
    const patches: Array<{ target_path: string; operation: string; metadata: { target_index: number } }> = [];
    desiredPaths.forEach((path, desiredIndex) => {
        const currentIndex = working.indexOf(path);
        if (currentIndex === -1 || currentIndex === desiredIndex) return;
        working.splice(currentIndex, 1);
        working.splice(desiredIndex, 0, path);
        patches.push({
            target_path: path,
            operation: 'reorder_section',
            metadata: { target_index: desiredIndex },
        });
    });
    return patches;
}

function buildPropagationPatches(
    sourceBlocks: StructuredBlock[],
    targetBlocks: StructuredBlock[],
) {
    const targetMap = new Map(targetBlocks.map(block => [block.path, block]));
    return sourceBlocks.flatMap(block => {
        const target = targetMap.get(block.path);
        if (!target || target.text === block.text) return [];
        return [{
            target_path: block.path,
            operation: 'replace_text',
            old_value: target.text,
            new_value: block.text,
        }];
    });
}

function detectSectionName(blocks: StructuredBlock[], index: number) {
    for (let i = index; i >= 0; i -= 1) {
        const candidate = blocks[i];
        if (candidate?.block_type === 'heading') {
            return candidate.text;
        }
    }
    return 'Profile';
}

function keepTheme(theme: 'light' | 'dark') {
    if (typeof document !== 'undefined') {
        document.documentElement.dataset.theme = theme;
    }
    if (typeof window !== 'undefined') {
        window.localStorage.setItem('cvfs-theme', theme);
    }
}

const EMPTY_BLOCKS: StructuredBlock[] = [];

function LivePreview({ blocks }: { blocks: StructuredBlock[] }) {
    if (!blocks.length) {
        return <div className="preview-empty">No structured blocks to preview.</div>;
    }

    return (
        <div className="preview-paper">
            {blocks.map(block => {
                if (block.metadata?.suppressed) return null;

                if (block.block_type === 'heading') {
                    return (
                        <h3 key={block.path} style={{ margin: '0 0 10px', fontSize: 16, fontWeight: 700 }}>
                            {block.text}
                        </h3>
                    );
                }

                if (block.block_type === 'bullet') {
                    return (
                        <div key={block.path} style={{ display: 'flex', gap: 8, marginBottom: 8, fontSize: 13, lineHeight: 1.5 }}>
                            <span aria-hidden="true">•</span>
                            <span>{block.text}</span>
                        </div>
                    );
                }

                if (block.block_type === 'skills') {
                    return (
                        <p key={block.path} style={{ margin: '0 0 10px', fontSize: 13, lineHeight: 1.5, fontWeight: 600 }}>
                            {block.text}
                        </p>
                    );
                }

                return (
                    <p key={block.path} style={{ margin: '0 0 10px', fontSize: 13, lineHeight: 1.5 }}>
                        {block.text}
                    </p>
                );
            })}
        </div>
    );
}

// ── modals ────────────────────────────────────────────────────────────────────

function UploadModal({ onClose, onDone }: { onClose: () => void; onDone: (doc: Document) => void }) {
    const [title, setTitle] = useState('');
    const [desc, setDesc] = useState('');
    const [file, setFile] = useState<File | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const ref = useRef<HTMLInputElement>(null);

    const submit = async () => {
        if (!title.trim() || !file) { setError('Title and file required.'); return; }
        setLoading(true); setError('');
        try {
            const doc = await uploadDocument(title.trim(), desc.trim() || null, file);
            await Promise.resolve(onDone(doc));
        } catch (e: unknown) {
            setError(e instanceof Error ? e.message : 'Upload failed');
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="overlay" onClick={onClose}>
            <div className="modal" onClick={e => e.stopPropagation()}>
                <div className="modal-title">Upload CV</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <input placeholder="Title" value={title} onChange={e => setTitle(e.target.value)} autoFocus />
                    <input placeholder="Description (optional)" value={desc} onChange={e => setDesc(e.target.value)} />
                    <div onClick={() => ref.current?.click()} style={{
                        border: '1px dashed var(--border-strong)', borderRadius: 5, padding: '16px 0',
                        textAlign: 'center', cursor: 'pointer', fontSize: 13,
                        color: file ? 'var(--text)' : 'var(--text-muted)',
                    }}>
                        {file ? file.name : 'Click to select .docx'}
                    </div>
                    <input ref={ref} type="file" accept=".docx" style={{ display: 'none' }} onChange={e => setFile(e.target.files?.[0] ?? null)} />
                    {error && <div style={{ fontSize: 12, color: 'var(--danger)' }}>{error}</div>}
                    <div style={{ display: 'flex', gap: 8 }}>
                        <button className="btn btn-ghost" style={{ flex: 1 }} onClick={onClose}>Cancel</button>
                        <button className="btn btn-primary" style={{ flex: 1 }} onClick={submit} disabled={loading}>
                            {loading ? 'Uploading…' : 'Upload'}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}

function BranchModal({
    version, initialPatches, onClose, onDone,
}: {
    version: Version;
    initialPatches?: Array<{
        target_path: string;
        operation: string;
        old_value?: string | null;
        new_value?: string | null;
        metadata?: Record<string, unknown>;
    }>;
    onClose: () => void;
    onDone: (v: Version) => void;
}) {
    const [name, setName] = useState('');
    const [label, setLabel] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const patches = initialPatches ?? [];

    const submit = async () => {
        if (!name.trim()) { setError('Branch name required.'); return; }
        setLoading(true); setError('');
        try {
            const v = await createBranch(version.id, name.trim(), label.trim() || null, patches as Record<string, unknown>[]);
            await Promise.resolve(onDone(v));
        } catch (e: unknown) {
            setError(e instanceof Error ? e.message : 'Failed');
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="overlay" onClick={onClose}>
            <div className="modal" onClick={e => e.stopPropagation()} style={{ maxWidth: 460 }}>
                <div className="modal-title">
                    New branch from <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 400 }}>{version.branch_name}</span>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <input placeholder="Branch name (e.g. ml-engineer)" value={name} onChange={e => setName(e.target.value)} autoFocus />
                    <input placeholder="Label (optional)" value={label} onChange={e => setLabel(e.target.value)} />
                    {patches.length > 0 && (
                        <div style={{ padding: '8px 10px', background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 4, fontSize: 12 }}>
                            <div className="label" style={{ marginBottom: 6 }}>Staged edits ({patches.length})</div>
                            {patches.map((p, i) => (
                                <div key={i} style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)', marginBottom: 2 }}>
                                    {p.operation === 'reorder_section'
                                        ? `↕ ${p.target_path} -> #${(p.metadata?.['target_index'] as number | undefined) ?? '?'} `
                                        : `± ${p.target_path}`}
                                </div>
                            ))}
                        </div>
                    )}
                    {error && <div style={{ fontSize: 12, color: 'var(--danger)' }}>{error}</div>}
                    <div style={{ display: 'flex', gap: 8 }}>
                        <button className="btn btn-ghost" style={{ flex: 1 }} onClick={onClose}>Cancel</button>
                        <button className="btn btn-primary" style={{ flex: 1 }} onClick={submit} disabled={loading}>
                            {loading ? 'Creating…' : 'Create branch'}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}

function SubmissionModal({ version, onClose, onDone }: { version: Version; onClose: () => void; onDone: (s: Submission) => void }) {
    const [company, setCompany] = useState('');
    const [role, setRole] = useState('');
    const [url, setUrl] = useState('');
    const [jd, setJd] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');

    const submit = async () => {
        if (!company.trim() || !role.trim()) { setError('Company and role required.'); return; }
        setLoading(true); setError('');
        try {
            const s = await createSubmission(version.id, company.trim(), role.trim(), url.trim() || null, jd.trim() || null);
            await Promise.resolve(onDone(s));
        } catch (e: unknown) {
            setError(e instanceof Error ? e.message : 'Failed');
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="overlay" onClick={onClose}>
            <div className="modal" onClick={e => e.stopPropagation()} style={{ maxWidth: 480 }}>
                <div className="modal-title">New submission from <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 400 }}>{version.branch_name}</span></div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ display: 'flex', gap: 8 }}>
                        <input placeholder="Company" value={company} onChange={e => setCompany(e.target.value)} autoFocus />
                        <input placeholder="Role title" value={role} onChange={e => setRole(e.target.value)} />
                    </div>
                    <input placeholder="Job URL (optional)" value={url} onChange={e => setUrl(e.target.value)} />
                    <textarea
                        placeholder="Paste job description (used for AI tailoring)"
                        value={jd} onChange={e => setJd(e.target.value)}
                        style={{ height: 100, resize: 'vertical' }}
                    />
                    {error && <div style={{ fontSize: 12, color: 'var(--danger)' }}>{error}</div>}
                    <div style={{ display: 'flex', gap: 8 }}>
                        <button className="btn btn-ghost" style={{ flex: 1 }} onClick={onClose}>Cancel</button>
                        <button className="btn btn-primary" style={{ flex: 1 }} onClick={submit} disabled={loading}>
                            {loading ? 'Saving…' : 'Create'}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}

function PublishModal({ version, onClose, onDone }: { version: Version; onClose: () => void; onDone: (asset: PublicAsset) => void }) {
    const [slug, setSlug] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');

    const submit = async () => {
        setLoading(true); setError('');
        try {
            const asset = await publishVersion(version.id, null, slug.trim() || null);
            await Promise.resolve(onDone(asset));
        } catch (e: unknown) {
            setError(e instanceof Error ? e.message : 'Failed');
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="overlay" onClick={onClose}>
            <div className="modal" onClick={e => e.stopPropagation()}>
                <div className="modal-title">Publish version</div>
                <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 12 }}>
                    Freezes an immutable public artifact. Existing shares remain stable.
                </p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <input placeholder="Custom slug (optional)" value={slug} onChange={e => setSlug(e.target.value)} autoFocus />
                    {error && <div style={{ fontSize: 12, color: 'var(--danger)' }}>{error}</div>}
                    <div style={{ display: 'flex', gap: 8 }}>
                        <button className="btn btn-ghost" style={{ flex: 1 }} onClick={onClose}>Cancel</button>
                        <button className="btn btn-primary" style={{ flex: 1 }} onClick={submit} disabled={loading}>
                            {loading ? 'Publishing…' : 'Publish'}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}

// ── content tab with inline editing ──────────────────────────────────────────

const INSERTABLE_BLOCK_TYPES = ['bullet', 'text', 'summary', 'skills'] as const;

function InsertComposer({ onAdd, onCancel }: { onAdd: (blockType: string, text: string) => void; onCancel: () => void }) {
    const [text, setText] = useState('');
    const [blockType, setBlockType] = useState<string>('bullet');

    const submit = () => {
        if (!text.trim()) return;
        onAdd(blockType, text.trim());
        setText('');
    };

    return (
        <div className="content-row" style={{ background: 'var(--bg-subtle, rgba(0,0,0,0.02))' }}>
            <div style={{ width: '100%' }}>
                <div style={{ display: 'flex', gap: 6, marginBottom: 6 }}>
                    <select value={blockType} onChange={e => setBlockType(e.target.value)} style={{ fontSize: 12 }}>
                        {INSERTABLE_BLOCK_TYPES.map(t => <option key={t} value={t}>{titleCase(t)}</option>)}
                    </select>
                </div>
                <textarea
                    value={text}
                    onChange={e => setText(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter' && e.metaKey) submit(); if (e.key === 'Escape') onCancel(); }}
                    placeholder="New line text…"
                    style={{ width: '100%', minHeight: 48, fontSize: 13, resize: 'vertical', marginBottom: 6 }}
                    autoFocus
                />
                <div style={{ display: 'flex', gap: 6 }}>
                    <button className="btn btn-primary" style={{ fontSize: 11, padding: '3px 8px' }} onClick={submit}>
                        Add line
                    </button>
                    <button className="btn btn-ghost" style={{ fontSize: 11, padding: '3px 8px' }} onClick={onCancel}>
                        Cancel
                    </button>
                </div>
            </div>
        </div>
    );
}

function InsertedRow({ insert, onRemove }: { insert: PendingInsert; onRemove: () => void }) {
    return (
        <div className="content-row row-pending" style={{ borderStyle: 'dashed' }}>
            <span style={{ fontSize: 14, color: 'var(--success, #16a34a)', lineHeight: 1.55, flex: 1, minWidth: 0 }}>
                + {insert.text}
            </span>
            <button
                className="btn btn-ghost"
                style={{ fontSize: 11, padding: '2px 10px', flexShrink: 0, alignSelf: 'flex-start' }}
                onClick={onRemove}
            >
                Remove
            </button>
        </div>
    );
}

function ContentTab({
    blocks,
    pendingEdits,
    pendingInserts,
    onEdit,
    onReorder,
    onInsert,
    onRemoveInsert,
}: {
    blocks: StructuredBlock[];
    pendingEdits: Map<string, PendingEdit>;
    pendingInserts: PendingInsert[];
    onEdit: (path: string, oldVal: string, newVal: string) => void;
    onReorder: (sourcePath: string, targetPath: string) => void;
    onInsert: (afterPath: string | null, blockType: string, text: string) => void;
    onRemoveInsert: (tempId: string) => void;
}) {
    const [editing, setEditing] = useState<string | null>(null);
    const [draft, setDraft] = useState('');
    const [draggingPath, setDraggingPath] = useState<string | null>(null);
    const [dragOverPath, setDragOverPath] = useState<string | null>(null);
    const [composingAfter, setComposingAfter] = useState<string | null | 'END'>(null);

    const rows = useMemo(() => blocks.map((block, index) => {
        const sectionName = detectSectionName(blocks, index);
        return {
            block,
            sectionName,
            label: semanticBlockLabel(block, sectionName),
        };
    }), [blocks]);

    const startEdit = (b: StructuredBlock) => {
        setEditing(b.path);
        setDraft(pendingEdits.get(b.path)?.new_value ?? b.text);
    };

    const saveEdit = (b: StructuredBlock) => {
        if (draft.trim() && draft !== b.text) {
            onEdit(b.path, b.text, draft.trim());
        }
        setEditing(null);
    };

    const cancelEdit = () => setEditing(null);

    const insertsAfter = (path: string | null) => pendingInserts.filter(insert => insert.afterPath === path);

    if (!blocks.length) return (
        <div style={{ padding: '20px 0', color: 'var(--text-faint)', fontSize: 13 }}>No content blocks parsed.</div>
    );

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
            {rows.map(({ block: b, label }) => {
                const pending = pendingEdits.get(b.path);
                const isEditing = editing === b.path;
                return (
                    <div key={b.path}>
                        <div
                            className={`content-row${pending ? ' row-pending' : ''}${dragOverPath === b.path ? ' row-drop-target' : ''}`}
                            draggable={!isEditing}
                            onDragStart={event => {
                                if (isEditing) return;
                                event.dataTransfer.effectAllowed = 'move';
                                event.dataTransfer.setData('text/plain', b.path);
                                setDraggingPath(b.path);
                            }}
                            onDragEnd={() => {
                                setDraggingPath(null);
                                setDragOverPath(null);
                            }}
                            onDragOver={event => {
                                event.preventDefault();
                                if (draggingPath && draggingPath !== b.path) {
                                    setDragOverPath(b.path);
                                }
                            }}
                            onDrop={event => {
                                event.preventDefault();
                                const sourcePath = event.dataTransfer.getData('text/plain');
                                if (sourcePath && sourcePath !== b.path) {
                                    onReorder(sourcePath, b.path);
                                }
                                setDragOverPath(null);
                                setDraggingPath(null);
                            }}
                            title={label}
                        >
                            {isEditing ? (
                                <div style={{ width: '100%' }}>
                                    <textarea
                                        value={draft}
                                        onChange={e => setDraft(e.target.value)}
                                        onKeyDown={e => { if (e.key === 'Enter' && e.metaKey) saveEdit(b); if (e.key === 'Escape') cancelEdit(); }}
                                        style={{ width: '100%', minHeight: 64, fontSize: 13, resize: 'vertical', marginBottom: 6 }}
                                        autoFocus
                                    />
                                    <div style={{ display: 'flex', gap: 6 }}>
                                        <button className="btn btn-primary" style={{ fontSize: 11, padding: '3px 8px' }} onClick={() => saveEdit(b)}>
                                            Stage edit
                                        </button>
                                        <button className="btn btn-ghost" style={{ fontSize: 11, padding: '3px 8px' }} onClick={cancelEdit}>
                                            Cancel
                                        </button>
                                    </div>
                                </div>
                            ) : (
                                <>
                                    <span style={{
                                        fontSize: 14,
                                        color: pending ? 'var(--warn)' : 'var(--text)',
                                        lineHeight: 1.55,
                                        flex: 1,
                                        minWidth: 0,
                                    }}>
                                        {pending ? pending.new_value : b.text}
                                    </span>
                                    <button
                                        className="btn btn-ghost"
                                        style={{ fontSize: 11, padding: '2px 10px', flexShrink: 0, alignSelf: 'flex-start' }}
                                        onClick={() => setComposingAfter(b.path)}
                                    >
                                        + Line
                                    </button>
                                    <button
                                        className="btn btn-ghost"
                                        style={{ fontSize: 11, padding: '2px 10px', flexShrink: 0, alignSelf: 'flex-start' }}
                                        onClick={() => startEdit(b)}
                                    >
                                        Edit
                                    </button>
                                </>
                            )}
                        </div>
                        {insertsAfter(b.path).map(insert => (
                            <InsertedRow key={insert.tempId} insert={insert} onRemove={() => onRemoveInsert(insert.tempId)} />
                        ))}
                        {composingAfter === b.path && (
                            <InsertComposer
                                onAdd={(blockType, text) => { onInsert(b.path, blockType, text); setComposingAfter(null); }}
                                onCancel={() => setComposingAfter(null)}
                            />
                        )}
                    </div>
                );
            })}
            {insertsAfter(null).map(insert => (
                <InsertedRow key={insert.tempId} insert={insert} onRemove={() => onRemoveInsert(insert.tempId)} />
            ))}
            {composingAfter === 'END' ? (
                <InsertComposer
                    onAdd={(blockType, text) => { onInsert(null, blockType, text); setComposingAfter(null); }}
                    onCancel={() => setComposingAfter(null)}
                />
            ) : (
                <button
                    className="btn btn-ghost"
                    style={{ fontSize: 12, padding: '6px 10px', marginTop: 4, alignSelf: 'flex-start' }}
                    onClick={() => setComposingAfter('END')}
                >
                    + Add line at end
                </button>
            )}
        </div>
    );
}

// ── submissions tab ───────────────────────────────────────────────────────────

function SubmissionsTab({
    submissions, loading,
    onNewSubmission, onRefresh, onStatusChange,
}: {
    submissions: Submission[];
    loading: boolean;
    onNewSubmission: () => void;
    onRefresh: () => void;
    onStatusChange: (submissionId: string, status: SubmissionStatus) => void;
}) {
    const [expanded, setExpanded] = useState<string | null>(null);
    const [aiLoading, setAiLoading] = useState<string | null>(null);
    const [statusLoading, setStatusLoading] = useState<string | null>(null);
    const [aiJd, setAiJd] = useState<Record<string, string>>({});
    const [suggestions, setSuggestions] = useState<Record<string, Suggestion[]>>({});

    const submittedCount = submissions.filter(s => isSubmittedStatus(s.status)).length;
    const passedScreeningCount = submissions.filter(s => s.status === 'pending_review').length;
    const successRate = submittedCount > 0
        ? Math.round((passedScreeningCount / submittedCount) * 100)
        : 0;

    const loadAi = async (s: Submission) => {
        const jd = aiJd[s.id] ?? s.job_description ?? '';
        if (!jd.trim()) return;
        setAiLoading(s.id);
        try {
            const res = await requestAiSuggestions(s.id, jd);
            setSuggestions(prev => ({ ...prev, [s.id]: res }));
            onRefresh();
        } catch { /* ignore */ }
        finally { setAiLoading(null); }
    };

    const toggleSuggestion = async (sub: Submission, sug: Suggestion, accepted: boolean) => {
        try {
            await updateSuggestion(sub.id, sug.id, accepted);
            setSuggestions(prev => ({
                ...prev,
                [sub.id]: (prev[sub.id] ?? sub.suggestions).map(s => s.id === sug.id ? { ...s, accepted } : s),
            }));
        } catch { /* ignore */ }
    };

    const changeStatus = async (sub: Submission, nextStatus: SubmissionStatus) => {
        if (sub.status === nextStatus) return;
        setStatusLoading(sub.id);
        try {
            const updated = await updateSubmissionStatus(sub.id, nextStatus);
            onStatusChange(updated.id, updated.status);
        } catch {
            // ignore for now
        } finally {
            setStatusLoading(null);
        }
    };

    if (loading) return <div style={{ padding: '20px 0', color: 'var(--text-faint)', fontSize: 13 }}>Loading…</div>;

    return (
        <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>{submissions.length} submission{submissions.length !== 1 ? 's' : ''}</span>
                <button className="btn btn-ghost" style={{ fontSize: 12 }} onClick={onNewSubmission}>+ New submission</button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8, marginBottom: 12 }}>
                <div className="status-card">
                    <div className="label" style={{ marginBottom: 4 }}>Submitted</div>
                    <div style={{ fontSize: 18, fontWeight: 600 }}>{submittedCount}</div>
                </div>
                <div className="status-card">
                    <div className="label" style={{ marginBottom: 4 }}>Passed screening</div>
                    <div style={{ fontSize: 18, fontWeight: 600 }}>{passedScreeningCount}</div>
                </div>
                <div className="status-card">
                    <div className="label" style={{ marginBottom: 4 }}>Success rate</div>
                    <div style={{ fontSize: 18, fontWeight: 600 }}>{successRate}%</div>
                </div>
            </div>

            {submissions.length === 0 && (
                <div style={{ padding: '20px 0', color: 'var(--text-faint)', fontSize: 13 }}>
                    No submissions yet. Create one to track a job application and get AI tailoring suggestions.
                </div>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                {submissions.map(s => {
                    const isOpen = expanded === s.id;
                    const sugs = suggestions[s.id] ?? s.suggestions;

                    return (
                        <div key={s.id} style={{ border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden' }}>
                            {/* header row */}
                            <div
                                onClick={() => setExpanded(isOpen ? null : s.id)}
                                style={{
                                    display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px',
                                    cursor: 'pointer', background: isOpen ? 'var(--hover)' : 'transparent',
                                }}
                            >
                                <svg width="8" height="8" viewBox="0 0 8 8" fill="currentColor" style={{ color: 'var(--text-faint)', transform: isOpen ? 'rotate(90deg)' : 'none', transition: 'transform 0.12s', flexShrink: 0 }}>
                                    <path d="M2 1l4 3-4 3V1z" />
                                </svg>
                                <span style={{ fontSize: 13, fontWeight: 500, flex: 1 }}>
                                    {s.company_name} — {s.role_title}
                                </span>
                                {statusBadge(s.status)}
                                <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>{fmt(s.created_at)}</span>
                            </div>

                            {/* expanded body */}
                            {isOpen && (
                                <div style={{ padding: '12px 14px', borderTop: '1px solid var(--border)', background: 'var(--surface)' }}>
                                    {s.job_url && (
                                        <a href={s.job_url} target="_blank" rel="noreferrer" style={{ fontSize: 12, color: 'var(--text-muted)', display: 'block', marginBottom: 10 }}>
                                            {s.job_url}
                                        </a>
                                    )}

                                    <div style={{ marginBottom: 12 }}>
                                        <div className="label" style={{ marginBottom: 6 }}>Application stage</div>
                                        <select
                                            value={s.status}
                                            onChange={e => changeStatus(s, e.target.value as SubmissionStatus)}
                                            disabled={statusLoading === s.id}
                                            style={{ maxWidth: 280 }}
                                        >
                                            {SUBMISSION_STATUS_OPTIONS.map(option => (
                                                <option key={option.value} value={option.value}>{option.label}</option>
                                            ))}
                                        </select>
                                    </div>

                                    {/* AI tailoring */}
                                    <div style={{ marginBottom: 12 }}>
                                        <div className="label" style={{ marginBottom: 6 }}>AI tailoring</div>
                                        <textarea
                                            placeholder="Paste or edit job description for AI suggestions…"
                                            value={aiJd[s.id] ?? s.job_description ?? ''}
                                            onChange={e => setAiJd(prev => ({ ...prev, [s.id]: e.target.value }))}
                                            style={{ height: 80, resize: 'vertical', fontSize: 12, marginBottom: 6 }}
                                        />
                                        <button
                                            className="btn btn-ghost"
                                            style={{ fontSize: 12 }}
                                            disabled={aiLoading === s.id || !(aiJd[s.id] ?? s.job_description)}
                                            onClick={() => loadAi(s)}
                                        >
                                            {aiLoading === s.id ? 'Generating…' : sugs.length > 0 ? 'Regenerate suggestions' : 'Get AI suggestions'}
                                        </button>
                                    </div>

                                    {/* suggestions list */}
                                    {sugs.length > 0 && (
                                        <div>
                                            <div className="label" style={{ marginBottom: 8 }}>Suggestions ({sugs.length})</div>
                                            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                                {sugs.map(sug => (
                                                    <div key={sug.id} style={{
                                                        borderLeft: `3px solid ${sug.accepted === true ? 'var(--ok)' : sug.accepted === false ? 'var(--danger)' : 'var(--border-strong)'}`,
                                                        paddingLeft: 10,
                                                    }}>
                                                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 3 }}>
                                                            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 10, color: 'var(--text-muted)' }}>
                                                                ± {sug.target_path}
                                                            </span>
                                                            {sug.metadata_json?.confidence !== undefined && (
                                                                <span style={{ fontSize: 10, color: 'var(--text-faint)' }}>
                                                                    {Math.round((sug.metadata_json.confidence as number) * 100)}% conf
                                                                </span>
                                                            )}
                                                        </div>
                                                        {sug.proposed_text && (
                                                            <div style={{ fontSize: 12, color: 'var(--text)', marginBottom: 4, lineHeight: 1.4 }}>
                                                                {sug.proposed_text}
                                                            </div>
                                                        )}
                                                        {sug.rationale && (
                                                            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 6, fontStyle: 'italic' }}>
                                                                {sug.rationale}
                                                            </div>
                                                        )}
                                                        <div style={{ display: 'flex', gap: 6 }}>
                                                            <button
                                                                className="btn btn-ghost"
                                                                style={{ fontSize: 11, padding: '2px 8px', color: sug.accepted === true ? 'var(--ok)' : 'var(--text-muted)', borderColor: sug.accepted === true ? 'var(--ok)' : 'var(--border)' }}
                                                                onClick={() => toggleSuggestion(s, sug, true)}
                                                            >
                                                                Accept
                                                            </button>
                                                            <button
                                                                className="btn btn-ghost"
                                                                style={{ fontSize: 11, padding: '2px 8px', color: sug.accepted === false ? 'var(--danger)' : 'var(--text-muted)', borderColor: sug.accepted === false ? 'var(--danger)' : 'var(--border)' }}
                                                                onClick={() => toggleSuggestion(s, sug, false)}
                                                            >
                                                                Reject
                                                            </button>
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

// ── main dashboard ────────────────────────────────────────────────────────────

type Modal = 'upload' | 'branch' | 'submission' | 'publish' | null;
type Tab = 'content' | 'patches' | 'submissions' | 'insights' | 'preview';

export default function Dashboard() {
    const [docs, setDocs] = useState<Document[]>([]);
    const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
    const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [modal, setModal] = useState<Modal>(null);
    const [publishedAnalytics, setPublishedAnalytics] = useState<Record<string, PublicAssetAnalytics>>({});
    const [recentlyPublishedSlug, setRecentlyPublishedSlug] = useState<string | null>(null);
    const [activeTab, setActiveTab] = useState<Tab>('content');
    const [submissions, setSubmissions] = useState<Submission[]>([]);
    const [allSubmissions, setAllSubmissions] = useState<Submission[]>([]);
    const [subsLoading, setSubsLoading] = useState(false);
    const [pendingEdits, setPendingEdits] = useState<Map<string, { old_value: string; new_value: string }>>(new Map());
    const [pendingInserts, setPendingInserts] = useState<PendingInsert[]>([]);
    const [draftOrder, setDraftOrder] = useState<string[] | null>(null);
    const [sidebarOpen, setSidebarOpen] = useState(false);
    const [docHovered, setDocHovered] = useState<string | null>(null);
    const [applyLoading, setApplyLoading] = useState(false);
    const [applyError, setApplyError] = useState('');
    const [insights, setInsights] = useState<InsightsResult | null>(null);
    const [uploadBranchLoading, setUploadBranchLoading] = useState(false);
    const [uploadBranchError, setUploadBranchError] = useState('');
    const [propagateLoading, setPropagateLoading] = useState(false);
    const [propagateError, setPropagateError] = useState('');
    const uploadBranchRef = useRef<HTMLInputElement>(null);
    const [theme, setTheme] = useState<'light' | 'dark'>('light');

    useEffect(() => {
        const stored = typeof window !== 'undefined' ? window.localStorage.getItem('cvfs-theme') : null;
        const prefersDark = typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;
        const nextTheme: 'light' | 'dark' = stored === 'dark' || stored === 'light'
            ? stored
            : (prefersDark ? 'dark' : 'light');
        setTheme(nextTheme);
        keepTheme(nextTheme);
    }, []);

    useEffect(() => {
        if (IS_DEMO) {
            setDocs(DEMO_DOCUMENTS);
            setAllSubmissions(DEMO_SUBMISSIONS);
            setSelectedDocId(DEMO_DOC_ID);
            setInsights(DEMO_INSIGHTS);
            setLoading(false);
            return;
        }
        Promise.all([fetchDocuments(), fetchSubmissions().catch(() => [])])
            .then(([d, allSubs]) => {
                setDocs(d);
                setAllSubmissions(allSubs);
                if (d.length) { setSelectedDocId(d[0].id); setSelectedVersionId(null); }
            })
            .catch(() => setError('Failed to load documents. Make sure the backend is running.'))
            .finally(() => setLoading(false));
    }, []);

    useEffect(() => {
        if (IS_DEMO || !selectedDocId) return;
        fetchInsights().then(setInsights).catch(() => setInsights(null));
    }, [selectedDocId]);

    useEffect(() => {
        setPendingEdits(new Map());
        setDraftOrder(null);
        setApplyError('');
        setApplyLoading(false);
        setPublishedAnalytics({});
        setRecentlyPublishedSlug(null);
        setPropagateError('');
    }, [selectedVersionId]);

    useEffect(() => {
        if (activeTab !== 'submissions' || !selectedVersionId) return;
        setSubsLoading(true);
        fetchSubmissions(selectedVersionId)
            .then(setSubmissions)
            .catch(() => { })
            .finally(() => setSubsLoading(false));
    }, [activeTab, selectedVersionId]);

    const selectedDoc = docs.find(d => d.id === selectedDocId) ?? null;
    const selectedVersion = selectedDoc?.versions.find(v => v.id === selectedVersionId) ?? null;
    const parentVersion = selectedDoc?.versions.find(v => v.id === selectedVersion?.parent_version_id) ?? null;
    const selectedDocVersionIds = new Set((selectedDoc?.versions ?? []).map(v => v.id));
    const selectedDocSubmissions = allSubmissions.filter(s => selectedDocVersionIds.has(s.version_id));
    const selectedDocSubmittedCount = selectedDocSubmissions.filter(s => isSubmittedStatus(s.status)).length;
    const selectedDocPassedScreeningCount = selectedDocSubmissions.filter(s => s.status === 'pending_review').length;
    const selectedDocSuccessRate = selectedDocSubmittedCount > 0
        ? Math.round((selectedDocPassedScreeningCount / selectedDocSubmittedCount) * 100)
        : 0;
    const publishedAssets = selectedVersion?.public_assets ?? [];
    const sortedPublishedAssets = [...publishedAssets].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    const publicBaseUrl = (process.env.NEXT_PUBLIC_BASE_URL ?? '').replace(/\/$/, '');

    const baseBlocks = selectedVersion?.structured_blocks ?? EMPTY_BLOCKS;
    const orderedBlocks = useMemo(
        () => applyPathOrder(baseBlocks, draftOrder),
        [baseBlocks, draftOrder],
    );
    const editedBlocks = useMemo(
        () => withPendingEdits(orderedBlocks, pendingEdits),
        [orderedBlocks, pendingEdits],
    );
    const previewBlocks = useMemo(
        () => withPendingInserts(editedBlocks, pendingInserts),
        [editedBlocks, pendingInserts],
    );
    const reorderPatches = useMemo(
        () => buildReorderPatches(baseBlocks.map(block => block.path), orderedBlocks.map(block => block.path)),
        [baseBlocks, orderedBlocks],
    );

    const resolveAssetUrl = (asset: PublicAsset): string => {
        if (asset.url) return asset.url;
        if (publicBaseUrl) return `${publicBaseUrl}/cv/${asset.slug}`;
        return `/cv/${asset.slug}`;
    };

    const loadPublishedAnalytics = async (slug: string) => {
        try {
            const stats = await fetchPublicAssetAnalytics(slug);
            setPublishedAnalytics(prev => ({ ...prev, [slug]: stats }));
        } catch {
            // swallow for now; UI button can be retried
        }
    };

    const refreshDocs = async () => {
        const fresh = await fetchDocuments().catch(() => docs);
        setDocs(fresh);
        refreshAllSubs();
        return fresh;
    };

    const refreshSubs = () => {
        if (!selectedVersionId) return;
        fetchSubmissions(selectedVersionId).then(setSubmissions).catch(() => { });
    };

    function refreshAllSubs() {
        fetchSubmissions().then(setAllSubmissions).catch(() => { });
    }

    const onUploadDone = (doc: Document) => {
        setDocs(prev => [doc, ...prev.filter(d => d.id !== doc.id)]);
        setSelectedDocId(doc.id);
        setSelectedVersionId(null);
        setModal(null);
    };

    const onBranchDone = async (v: Version) => {
        const fresh = await refreshDocs();
        const doc = fresh.find(d => d.id === selectedDocId);
        if (doc?.versions.find(x => x.id === v.id)) setSelectedVersionId(v.id);
        setPendingEdits(new Map());
        setDraftOrder(null);
        setModal(null);
    };

    const onSubmissionDone = (s: Submission) => {
        setSubmissions(prev => [s, ...prev]);
        setAllSubmissions(prev => [s, ...prev]);
        setModal(null);
        setActiveTab('submissions');
    };

    const handleSubmissionStatusChange = (submissionId: string, status: SubmissionStatus) => {
        setSubmissions(prev => prev.map(s => (s.id === submissionId ? { ...s, status } : s)));
        setAllSubmissions(prev => prev.map(s => (s.id === submissionId ? { ...s, status } : s)));
    };

    const stageEdit = (path: string, old_value: string, new_value: string) => {
        setPendingEdits(prev => {
            const next = new Map(prev);
            if (new_value === old_value) {
                next.delete(path);
            } else {
                next.set(path, { old_value, new_value });
            }
            return next;
        });
    };

    const stageReorder = (sourcePath: string, targetPath: string) => {
        const baselinePaths = (draftOrder ?? baseBlocks.map(block => block.path));
        const nextPaths = movePath(baselinePaths, sourcePath, targetPath);
        setDraftOrder(nextPaths);
    };

    const stageInsert = (afterPath: string | null, blockType: string, text: string) => {
        setPendingInserts(prev => [
            ...prev,
            { tempId: `insert-${Date.now()}-${prev.length}`, afterPath, block_type: blockType, text },
        ]);
    };

    const removeInsert = (tempId: string) => {
        setPendingInserts(prev => prev.filter(insert => insert.tempId !== tempId));
    };

    const discardEdits = () => {
        setPendingEdits(new Map());
        setPendingInserts([]);
        setDraftOrder(null);
    };

    const handleUploadToBranch = async (file: File) => {
        if (!selectedDocId || !selectedVersionId) return;
        setUploadBranchLoading(true);
        setUploadBranchError('');
        try {
            await uploadDocxToBranch(selectedDocId, selectedVersionId, file);
            await refreshDocs();
        } catch (e: unknown) {
            setUploadBranchError(e instanceof Error ? e.message : 'Upload failed');
        } finally {
            setUploadBranchLoading(false);
        }
    };

    const handleCopyBranchMarkdown = (versionId: string) => {
        if (!selectedDoc) return;
        const version = selectedDoc.versions.find(v => v.id === versionId);
        if (!version) return;
        const versionMap = new Map(selectedDoc.versions.map(v => [v.id, v]));
        const parentName = version.parent_version_id ? versionMap.get(version.parent_version_id)?.branch_name : undefined;
        const md = `# ${selectedDoc.title}\n\n${versionToMarkdown(version, parentName)}`;
        navigator.clipboard.writeText(md).catch(() => {});
    };

    const applyStagedEdits = async () => {
        if (!selectedVersionId || !stagedPatches.length) return;
        setApplyLoading(true);
        setApplyError('');
        try {
            await appendPatches(selectedVersionId, stagedPatches as Record<string, unknown>[]);
            await refreshDocs();
            setPendingEdits(new Map());
            setPendingInserts([]);
            setDraftOrder(null);
        } catch (e: unknown) {
            setApplyError(e instanceof Error ? e.message : 'Failed to apply edits');
        } finally {
            setApplyLoading(false);
        }
    };

    const handleDeleteDoc = async (docId: string) => {
        if (IS_DEMO) return;
        if (!confirm('Delete this CV and all its branches? This cannot be undone.')) return;
        try {
            await deleteDocument(docId);
            const updated = docs.filter(d => d.id !== docId);
            setDocs(updated);
            if (selectedDocId === docId) {
                setSelectedDocId(updated[0]?.id ?? null);
                setSelectedVersionId(null);
            }
        } catch (e: unknown) {
            alert(e instanceof Error ? e.message : 'Delete failed');
        }
    };

    const handleDeleteVersion = async (versionId: string) => {
        if (IS_DEMO) return;
        const hasChildren = selectedDoc?.versions.some(v => v.parent_version_id === versionId);
        const msg = hasChildren
            ? 'Delete this branch and all its sub-branches? This cannot be undone.'
            : 'Delete this branch? This cannot be undone.';
        if (!confirm(msg)) return;
        try {
            await deleteVersion(versionId);
            const fresh = await refreshDocs();
            if (selectedVersionId === versionId) {
                const doc = fresh.find(d => d.id === selectedDocId) ?? null;
                if (!doc) setSelectedDocId(null);
                setSelectedVersionId(null);
            }
        } catch (e: unknown) {
            alert(e instanceof Error ? e.message : 'Delete failed');
        }
    };

    const handlePropagate = async (versionId: string) => {
        if (IS_DEMO || !selectedDoc) return;
        const version = selectedDoc.versions.find(v => v.id === versionId);
        if (!version || !version.patches.length) return;
        const descendants = getDescendants(selectedDoc.versions, versionId);
        if (!descendants.length) return;
        const msg = `Propagate ${version.patches.length} patch${version.patches.length !== 1 ? 'es' : ''} from "${version.branch_name}" to ${descendants.length} downstream branch${descendants.length !== 1 ? 'es' : ''}?`;
        if (!confirm(msg)) return;
        setPropagateLoading(true);
        setPropagateError('');
        try {
            const sourceBlocks = version.structured_blocks ?? [];
            const operations = descendants.flatMap(descendant => {
                const patches = buildPropagationPatches(
                    sourceBlocks,
                    descendant.structured_blocks ?? [],
                );
                if (!patches.length) return [];
                return [appendPatches(descendant.id, patches as Record<string, unknown>[])];
            });
            if (!operations.length) {
                setPropagateError('No downstream blocks needed overriding.');
                return;
            }
            await Promise.all(operations);
            await refreshDocs();
        } catch (e: unknown) {
            setPropagateError(e instanceof Error ? e.message : 'Propagation failed');
        } finally {
            setPropagateLoading(false);
        }
    };
    const selectVersion = (id: string) => {
        setSelectedVersionId(id);
        setActiveTab('content');
    };

    const openBranchModal = () => {
        if (IS_DEMO || !selectedDoc) return;
        const baseVersionId = selectedVersionId
            ?? selectedDoc.root_version_id
            ?? selectedDoc.versions[0]?.id
            ?? null;
        if (!baseVersionId) return;
        setSelectedVersionId(baseVersionId);
        setModal('branch');
    };

    const editPatches = [...pendingEdits.entries()].map(([path, { old_value, new_value }]) => ({
        target_path: path,
        operation: 'replace_text',
        old_value,
        new_value,
    }));
    const insertPatches = buildInsertPatches(pendingInserts);
    const stagedPatches = [...editPatches, ...reorderPatches, ...insertPatches];
    const pendingCount = stagedPatches.length;

    const logout = async () => {
        await fetch('/api/auth/logout', { method: 'POST' });
        window.location.href = '/login';
    };

    const toggleTheme = () => {
        const nextTheme = theme === 'dark' ? 'light' : 'dark';
        setTheme(nextTheme);
        keepTheme(nextTheme);
    };

    return (
        <div className="dashboard-root">
            {/* top bar */}
            <div className="topbar">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                    <Link href="/" style={{ fontSize: 13, fontWeight: 600, color: 'var(--text)', textDecoration: 'none' }}>
                        cvfs
                    </Link>
                    {docs.length > 0 && (
                        <select
                            className="doc-switcher"
                            value={selectedDocId ?? ''}
                            onChange={event => {
                                const nextDocId = event.target.value || null;
                                setSelectedDocId(nextDocId);
                                setSelectedVersionId(null);
                                setActiveTab('content');
                            }}
                            aria-label="Select CV document"
                        >
                            {!selectedDocId && <option value="">Select document</option>}
                            {docs.map(doc => (
                                <option key={doc.id} value={doc.id}>{doc.title}</option>
                            ))}
                        </select>
                    )}
                    {!loading && !error && docs.length === 0 && (
                        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>No CV uploaded</span>
                    )}
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <button className="btn btn-ghost theme-toggle" onClick={toggleTheme} title="Toggle theme" aria-label="Toggle theme">
                        {theme === 'dark' ? '☀' : '☾'}
                    </button>
                    {IS_DEMO && (
                        <span style={{ fontSize: 11, padding: '2px 10px', background: 'var(--selected-border)', color: '#fff', borderRadius: 9999, fontWeight: 600, letterSpacing: '0.04em' }}>
                            DEMO
                        </span>
                    )}
                    {!IS_DEMO && (
                        <button className="btn btn-primary" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => setModal('upload')}>
                            + Upload CV
                        </button>
                    )}
                    {!IS_DEMO && selectedDoc && (
                        <button className="btn btn-danger" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => handleDeleteDoc(selectedDoc.id)}>
                            Delete CV
                        </button>
                    )}
                    {!IS_DEMO && (
                        <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} onClick={logout}>
                            Sign out
                        </button>
                    )}
                </div>
            </div>

            <div className="dashboard-body">
                {/* sidebar overlay on mobile */}
                {sidebarOpen && (
                    <div
                        className="sidebar-overlay"
                        onClick={() => setSidebarOpen(false)}
                    />
                )}

                {/* left panel */}
                <div className={`sidebar${sidebarOpen ? ' sidebar-open' : ''}`}>
                    {loading && <div style={{ padding: 16, fontSize: 13, color: 'var(--text-faint)' }}>Loading…</div>}
                    {error && <div style={{ padding: 16, fontSize: 13, color: 'var(--danger)' }}>{error}</div>}

                    {!loading && !error && docs.length === 0 && (
                        <div style={{ padding: 16 }}>
                            <p style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 12 }}>No CVs yet.</p>
                            <button className="btn btn-primary" style={{ width: '100%' }} onClick={() => setModal('upload')}>
                                Upload your first CV
                            </button>
                        </div>
                    )}

                    {docs.length > 0 && (
                        <>
                            <div style={{ padding: '10px 12px 6px' }}>
                                <div className="label" style={{ marginBottom: 6 }}>Documents</div>
                                {docs.map(d => (
                                    <div
                                        key={d.id}
                                        onMouseEnter={() => setDocHovered(d.id)}
                                        onMouseLeave={() => setDocHovered(null)}
                                        onClick={() => {
                                            setSelectedDocId(d.id);
                                            setSelectedVersionId(null);
                                            setActiveTab('content');
                                            setSidebarOpen(false);
                                        }}
                                        style={{
                                            padding: '5px 8px', borderRadius: 4, cursor: 'pointer',
                                            fontSize: 13, fontWeight: d.id === selectedDocId ? 600 : 400,
                                            background: d.id === selectedDocId ? 'var(--selected-bg)' : 'transparent',
                                            display: 'flex', alignItems: 'flex-start', gap: 4,
                                        }}
                                    >
                                        <div style={{ flex: 1, minWidth: 0 }}>
                                            <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.title}</div>
                                            <div style={{ fontSize: 11, color: 'var(--text-faint)', marginTop: 1 }}>
                                                {d.versions.length} version{d.versions.length !== 1 ? 's' : ''}
                                            </div>
                                        </div>
                                        {docHovered === d.id && (
                                            <button
                                                onClick={e => { e.stopPropagation(); handleDeleteDoc(d.id); }}
                                                title="Delete CV"
                                                aria-label="Delete CV"
                                                style={{
                                                    background: 'none', border: 'none', cursor: 'pointer',
                                                    color: 'var(--danger)', fontSize: 14, lineHeight: 1, padding: '2px 2px',
                                                    flexShrink: 0,
                                                }}
                                            >
                                                ×
                                            </button>
                                        )}
                                    </div>
                                ))}
                            </div>

                            <hr className="divider" style={{ margin: '4px 0' }} />

                            {selectedDoc && (
                                <div style={{ padding: '6px 0' }}>
                                    <div className="label" style={{ padding: '0 12px 6px' }}>Branches</div>
                                    <CVTree
                                        versions={selectedDoc.versions}
                                        selectedVersionId={selectedVersionId}
                                        onSelect={selectVersion}
                                        onDeleteVersion={handleDeleteVersion}
                                        onCopyMarkdown={handleCopyBranchMarkdown}
                                        onPropagate={handlePropagate}
                                    />
                                </div>
                            )}
                        </>
                    )}
                </div>

                {/* main panel */}
                <div className="main-panel">
                    {loading && <div style={{ padding: 20, fontSize: 13, color: 'var(--text-faint)' }}>Loading…</div>}
                    {error && <div style={{ padding: 20, fontSize: 13, color: 'var(--danger)' }}>{error}</div>}

                    {!selectedVersion && !loading && !error && (
                        <div style={{ padding: '16px 20px', overflow: 'auto' }}>
                            {selectedDoc ? (
                                <div style={{ border: '1px solid var(--border)', borderRadius: 8, background: 'var(--panel)', padding: 12 }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                                        <div style={{ minWidth: 0 }}>
                                            <div className="label" style={{ marginBottom: 3 }}>Dashboard overview</div>
                                            <div style={{ fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                                {selectedDoc.title}
                                            </div>
                                        </div>
                                        <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>{selectedDoc.versions.length} version{selectedDoc.versions.length !== 1 ? 's' : ''}</span>
                                    </div>

                                    <div style={{ color: 'var(--text-faint)', fontSize: 13, marginBottom: 10 }}>
                                        Select a branch to view details.
                                    </div>

                                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: 8, marginBottom: 10 }}>
                                        <div style={{ border: '1px solid var(--border)', borderRadius: 6, padding: '8px 10px', background: 'var(--surface)' }}>
                                            <div className="label" style={{ marginBottom: 3 }}>Submissions</div>
                                            <div style={{ fontSize: 18, fontWeight: 600 }}>{selectedDocSubmissions.length}</div>
                                        </div>
                                        <div style={{ border: '1px solid var(--border)', borderRadius: 6, padding: '8px 10px', background: 'var(--surface)' }}>
                                            <div className="label" style={{ marginBottom: 3 }}>Submitted</div>
                                            <div style={{ fontSize: 18, fontWeight: 600 }}>{selectedDocSubmittedCount}</div>
                                        </div>
                                        <div style={{ border: '1px solid var(--border)', borderRadius: 6, padding: '8px 10px', background: 'var(--surface)' }}>
                                            <div className="label" style={{ marginBottom: 3 }}>Passed screening</div>
                                            <div style={{ fontSize: 18, fontWeight: 600 }}>{selectedDocPassedScreeningCount}</div>
                                        </div>
                                        <div style={{ border: '1px solid var(--border)', borderRadius: 6, padding: '8px 10px', background: 'var(--surface)' }}>
                                            <div className="label" style={{ marginBottom: 3 }}>Success rate</div>
                                            <div style={{ fontSize: 18, fontWeight: 600 }}>{selectedDocSuccessRate}%</div>
                                        </div>
                                    </div>

                                    <div style={{ marginTop: 10 }}>
                                        <BranchTopology
                                            versions={selectedDoc.versions}
                                            selectedVersionId={selectedVersionId}
                                            onSelect={selectVersion}
                                            onCreateBranch={!IS_DEMO ? openBranchModal : undefined}
                                        />
                                    </div>

                                    {insights?.has_data && (
                                        <div style={{ marginTop: 10 }}>
                                            <div className="label" style={{ marginBottom: 8 }}>NLP insights</div>
                                            <InsightsPanel data={insights} />
                                        </div>
                                    )}
                                </div>
                            ) : (
                                <div style={{ paddingTop: 60, textAlign: 'center', color: 'var(--text-faint)', fontSize: 13 }}>
                                    Select a resume to view details.
                                </div>
                            )}
                        </div>
                    )}

                    {selectedVersion && selectedDoc && !loading && !error && (
                        <div className="branch-workspace">
                            <aside className="branch-workspace-left">
                                <BranchTopology
                                    versions={selectedDoc.versions}
                                    selectedVersionId={selectedVersionId}
                                    onSelect={selectVersion}
                                    onCreateBranch={!IS_DEMO ? openBranchModal : undefined}
                                />
                            </aside>

                            <div className="branch-workspace-main">
                                <div style={{ padding: '16px 20px 0', flexShrink: 0 }}>
                                    <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 12, gap: 12 }}>
                                        <div style={{ minWidth: 0 }}>
                                            <h2 style={{ fontSize: 17, fontWeight: 600, marginBottom: 3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                                {selectedVersion.version_label || selectedVersion.branch_name}
                                            </h2>
                                            <div style={{ display: 'flex', gap: 14, fontSize: 12, color: 'var(--text-muted)', flexWrap: 'wrap' }}>
                                                {selectedVersion.parent_version_id ? (
                                                    <span>
                                                        branched from{' '}
                                                        <span style={{ fontFamily: 'var(--font-mono)' }}>
                                                            {parentVersion?.branch_name ?? '…'}
                                                        </span>
                                                    </span>
                                                ) : (
                                                    <span className="badge badge-draft" style={{ fontFamily: 'var(--font-mono)' }}>root</span>
                                                )}
                                                <span>{fmt(selectedVersion.created_at)}</span>
                                                {selectedVersion.patches.length > 0 && (
                                                    <span>{selectedVersion.patches.length} patch{selectedVersion.patches.length !== 1 ? 'es' : ''}</span>
                                                )}
                                            </div>
                                        </div>

                                        <div className="action-buttons">
                                            {!IS_DEMO && <button className="btn btn-ghost" onClick={openBranchModal}>Branch</button>}
                                            {!IS_DEMO && <button className="btn btn-ghost" onClick={() => { setModal('submission'); }}>Submit</button>}
                                            {!IS_DEMO && <button className="btn btn-ghost" onClick={() => setModal('publish')}>Publish</button>}
                                            {!IS_DEMO && selectedVersion.patches.length > 0 && selectedDoc && getDescendants(selectedDoc.versions, selectedVersion.id).length > 0 && (
                                                <button
                                                    className="btn btn-ghost"
                                                    style={{ color: '#7c3aed', borderColor: '#c4b5fd' }}
                                                    onClick={() => handlePropagate(selectedVersion.id)}
                                                    disabled={propagateLoading}
                                                    title="Apply this version's patches to all descendant branches"
                                                >
                                                    {propagateLoading ? 'Propagating…' : 'Propagate ↓'}
                                                </button>
                                            )}
                                            {IS_DEMO && (
                                                <a href="/demo-cv.docx" download="alex-rivera-cv.docx" className="btn btn-ghost">
                                                    ↓ DOCX
                                                </a>
                                            )}
                                            {!IS_DEMO && selectedVersion.artifact_docx_key && selectedDoc && (
                                                <a href={downloadVersionUrl(selectedDoc.id, selectedVersion.id)} download className="btn btn-ghost">
                                                    ↓ DOCX
                                                </a>
                                            )}
                                            {!IS_DEMO && (
                                                <>
                                                    <button
                                                        className="btn btn-ghost"
                                                        onClick={() => uploadBranchRef.current?.click()}
                                                        disabled={uploadBranchLoading}
                                                        title="Upload a new DOCX to this branch — diff is computed automatically"
                                                    >
                                                        {uploadBranchLoading ? 'Uploading…' : '↑ DOCX'}
                                                    </button>
                                                    <input
                                                        ref={uploadBranchRef}
                                                        type="file"
                                                        accept=".docx"
                                                        style={{ display: 'none' }}
                                                        onChange={e => {
                                                            const f = e.target.files?.[0];
                                                            if (f) handleUploadToBranch(f);
                                                            e.target.value = '';
                                                        }}
                                                    />
                                                </>
                                            )}
                                        </div>
                                    </div>

                                    {sortedPublishedAssets.length > 0 && (
                                        <details className="published-menu">
                                            <summary>
                                                <span style={{ color: 'var(--ok)', fontWeight: 600, fontSize: 12 }}>
                                                    Published variants ({sortedPublishedAssets.length})
                                                </span>
                                                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                                    {recentlyPublishedSlug ? `Latest: ${recentlyPublishedSlug}` : 'Expand'}
                                                </span>
                                            </summary>
                                            <div className="published-list">
                                                {sortedPublishedAssets.map(asset => {
                                                    const stats = publishedAnalytics[asset.slug];
                                                    return (
                                                        <div key={asset.id} className="published-item">
                                                            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                                                                <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--ok)', fontSize: 12 }}>{asset.slug}</span>
                                                                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{fmt(asset.created_at)}</span>
                                                                {recentlyPublishedSlug === asset.slug && (
                                                                    <span style={{ fontSize: 10, color: 'var(--ok)', background: 'var(--ok-soft)', padding: '1px 6px', borderRadius: 9999 }}>
                                                                        New
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
                                                                <a href={resolveAssetUrl(asset)} target="_blank" rel="noreferrer" style={{ color: 'var(--ok)', fontSize: 12, textDecoration: 'underline' }}>
                                                                    Share link
                                                                </a>
                                                                <span style={{ color: 'var(--text-faint)' }}>|</span>
                                                                <a href={getPublicPdfUrl(asset.slug)} target="_blank" rel="noreferrer" style={{ color: 'var(--ok)', fontSize: 12, textDecoration: 'underline' }}>
                                                                    View PDF
                                                                </a>
                                                            </div>
                                                            <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 6 }}>
                                                                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                                                    {stats
                                                                        ? (
                                                                            <>
                                                                                {stats.view_count} view{stats.view_count !== 1 ? 's' : ''}
                                                                                {stats.last_viewed_at && (
                                                                                    <> · last {fmt(stats.last_viewed_at)}</>
                                                                                )}
                                                                            </>
                                                                        )
                                                                        : 'No stats yet'}
                                                                </span>
                                                                <button
                                                                    className="btn btn-ghost"
                                                                    style={{ fontSize: 11, padding: '2px 8px' }}
                                                                    onClick={() => loadPublishedAnalytics(asset.slug)}
                                                                >
                                                                    {stats ? 'Refresh stats' : 'Fetch stats'}
                                                                </button>
                                                            </div>
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </details>
                                    )}

                                    {pendingCount > 0 && (
                                        <div className="warning-strip">
                                            <span className="text">
                                                {pendingCount} staged change{pendingCount !== 1 ? 's' : ''}
                                                {reorderPatches.length > 0 && ` (${reorderPatches.length} reorder${reorderPatches.length !== 1 ? 's' : ''})`}
                                            </span>
                                            <button
                                                className="btn warning-cta"
                                                style={{ fontSize: 12, padding: '3px 10px' }}
                                                onClick={applyStagedEdits}
                                                disabled={applyLoading}
                                            >
                                                {applyLoading ? 'Applying…' : 'Apply to branch'}
                                            </button>
                                            <button className="btn btn-ghost" style={{ fontSize: 12, padding: '3px 8px' }} onClick={() => setModal('branch')}>
                                                Save as new branch
                                            </button>
                                            {reorderPatches.length > 0 && (
                                                <button className="btn btn-ghost" style={{ fontSize: 12, padding: '3px 8px' }} onClick={() => setDraftOrder(null)}>
                                                    Reset order
                                                </button>
                                            )}
                                            <button className="btn btn-ghost" style={{ fontSize: 12, padding: '3px 8px' }} onClick={discardEdits}>
                                                Discard
                                            </button>
                                            {applyError && (
                                                <span style={{ color: 'var(--danger)', fontSize: 12, flexBasis: '100%' }}>
                                                    {applyError}
                                                </span>
                                            )}
                                        </div>
                                    )}

                                    {uploadBranchError && (
                                        <div style={{
                                            padding: '6px 12px', background: '#fef2f2', border: '1px solid #fca5a5',
                                            borderRadius: 5, marginBottom: 12, fontSize: 12, color: '#b91c1c',
                                            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                                        }}>
                                            <span>{uploadBranchError}</span>
                                            <button className="btn btn-ghost" style={{ fontSize: 11, padding: '1px 6px' }} onClick={() => setUploadBranchError('')}>×</button>
                                        </div>
                                    )}

                                    {propagateError && (
                                        <div style={{
                                            padding: '6px 12px', background: '#fef2f2', border: '1px solid #fca5a5',
                                            borderRadius: 5, marginBottom: 12, fontSize: 12, color: '#b91c1c',
                                            display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                                        }}>
                                            <span>{propagateError}</span>
                                            <button className="btn btn-ghost" style={{ fontSize: 11, padding: '1px 6px' }} onClick={() => setPropagateError('')}>×</button>
                                        </div>
                                    )}

                                    <div style={{ display: 'flex', gap: 0, borderBottom: '1px solid var(--border)', overflowX: 'auto' }}>
                                        {(['content', 'patches', 'submissions', 'insights', 'preview'] as Tab[]).map(t => (
                                            <button
                                                key={t}
                                                onClick={() => setActiveTab(t)}
                                                style={{
                                                    padding: '6px 14px', fontSize: 13, background: 'none', border: 'none',
                                                    cursor: 'pointer', color: activeTab === t ? 'var(--text)' : 'var(--text-muted)',
                                                    borderBottom: activeTab === t ? '2px solid var(--text)' : '2px solid transparent',
                                                    fontWeight: activeTab === t ? 500 : 400,
                                                    marginBottom: -1, transition: 'color 0.1s', whiteSpace: 'nowrap',
                                                }}
                                            >
                                                {t === 'patches' ? `Changes (${selectedVersion.patches.length})` : t.charAt(0).toUpperCase() + t.slice(1)}
                                            </button>
                                        ))}
                                    </div>
                                </div>

                                <div style={{ padding: activeTab === 'preview' ? 0 : '16px 20px', flex: 1, overflow: activeTab === 'preview' ? 'hidden' : 'auto' }}>
                                    {activeTab === 'content' && (
                                        <div className="editor-preview-layout">
                                            <div className="editor-pane">
                                                <ContentTab
                                                    blocks={orderedBlocks}
                                                    pendingEdits={pendingEdits}
                                                    pendingInserts={pendingInserts}
                                                    onEdit={stageEdit}
                                                    onReorder={stageReorder}
                                                    onInsert={stageInsert}
                                                    onRemoveInsert={removeInsert}
                                                />
                                            </div>
                                            <div className="preview-pane">
                                                <div className="preview-header">
                                                    <div>
                                                        <div className="label">Live Preview</div>
                                                        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                                                            Updates instantly as you edit and reorder blocks.
                                                        </div>
                                                    </div>
                                                </div>
                                                <LivePreview blocks={previewBlocks} />
                                            </div>
                                        </div>
                                    )}
                                    {activeTab === 'patches' && (() => {
                                        const inherited = selectedDoc ? computeInheritedPatches(selectedDoc.versions, selectedVersion.id) : [];
                                        const parentBranch = selectedDoc?.versions.find(v => v.id === selectedVersion.parent_version_id)?.branch_name;
                                        return (
                                            <DiffViewer
                                                patches={selectedVersion.patches}
                                                parentBlocks={parentVersion?.structured_blocks ?? []}
                                                currentBlocks={previewBlocks}
                                                inheritedPatches={inherited}
                                                ancestorLabel={parentBranch}
                                            />
                                        );
                                    })()}
                                    {activeTab === 'submissions' && (
                                        <SubmissionsTab
                                            submissions={IS_DEMO
                                                ? DEMO_SUBMISSIONS.filter(s => {
                                                    const doc = DEMO_DOCUMENTS.find(d => d.id === selectedDocId);
                                                    return doc?.versions.some(v => v.id === s.version_id);
                                                })
                                                : submissions}
                                            loading={subsLoading}
                                            onNewSubmission={() => !IS_DEMO && setModal('submission')}
                                            onRefresh={() => !IS_DEMO && refreshSubs()}
                                            onStatusChange={handleSubmissionStatusChange}
                                        />
                                    )}
                                    {activeTab === 'insights' && (
                                        <InsightsPanel data={insights} />
                                    )}
                                    {activeTab === 'preview' && (
                                        IS_DEMO
                                            ? <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: 'var(--text-faint)', fontSize: 13 }}>Preview not available in demo mode.</div>
                                            : <PDFPreview documentId={selectedDoc.id} versionId={selectedVersion.id} />
                                    )}
                                </div>
                            </div>
                        </div>
                    )}
                </div>
            </div>

            {/* modals */}
            {modal === 'upload' && (
                <UploadModal onClose={() => setModal(null)} onDone={onUploadDone} />
            )}
            {modal === 'branch' && selectedVersion && (
                <BranchModal
                    version={selectedVersion}
                    initialPatches={stagedPatches}
                    onClose={() => setModal(null)}
                    onDone={onBranchDone}
                />
            )}
            {modal === 'submission' && selectedVersion && (
                <SubmissionModal version={selectedVersion} onClose={() => setModal(null)} onDone={onSubmissionDone} />
            )}
            {modal === 'publish' && selectedVersion && (
                <PublishModal
                    version={selectedVersion}
                    onClose={() => setModal(null)}
                    onDone={asset => {
                        setModal(null);
                        setRecentlyPublishedSlug(asset.slug);
                        setPublishedAnalytics({});
                        refreshDocs();
                    }}
                />
            )}
        </div>
    );
}
