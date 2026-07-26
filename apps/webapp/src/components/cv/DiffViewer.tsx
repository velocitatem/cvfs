'use client';

import { useMemo, useState } from 'react';

import { Patch, StructuredBlock } from '@/libs/api';

const OP_SYMBOL: Record<string, string> = {
    replace_text: '±', remove_block: '−', reorder_section: '↕', boost_keyword: '+', insert_block: '+',
};

function PatchRow({ p, dim }: { p: Patch; dim?: boolean }) {
    return (
        <div style={{ borderLeft: '2px solid var(--border-strong)', paddingLeft: 12, opacity: dim ? 0.6 : 1 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)' }}>
                    {OP_SYMBOL[p.operation] ?? '·'} {p.target_path}
                </span>
                <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>{p.operation}</span>
            </div>
            {p.old_value && (
                <div style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 12,
                    lineHeight: 1.5,
                    padding: '3px 6px',
                    background: 'var(--danger-soft)',
                    border: '1px solid var(--danger-border)',
                    borderRadius: 3,
                    marginBottom: 3,
                    color: 'var(--danger)',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                }}>
                    − {p.old_value}
                </div>
            )}
            {p.new_value && (
                <div style={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: 12,
                    lineHeight: 1.5,
                    padding: '3px 6px',
                    background: 'var(--ok-soft)',
                    border: '1px solid color-mix(in srgb, var(--ok) 35%, transparent)',
                    borderRadius: 3,
                    color: 'var(--ok)',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                }}>
                    + {p.new_value}
                </div>
            )}
        </div>
    );
}

type ChangeEntry = {
    path: string;
    kind: 'added' | 'removed' | 'modified' | 'moved';
    oldText?: string;
    newText?: string;
    oldIndex?: number;
    newIndex?: number;
};

function buildTextChanges(parentBlocks: StructuredBlock[], currentBlocks: StructuredBlock[]): ChangeEntry[] {
    const parentMap = new Map(parentBlocks.map((block, index) => [block.path, { block, index }]));
    const seen = new Set<string>();
    const entries: ChangeEntry[] = [];

    currentBlocks.forEach((block, index) => {
        const parentItem = parentMap.get(block.path);
        seen.add(block.path);
        if (!parentItem) {
            entries.push({ path: block.path, kind: 'added', newText: block.text, newIndex: index });
            return;
        }
        if (parentItem.block.text !== block.text) {
            entries.push({
                path: block.path,
                kind: 'modified',
                oldText: parentItem.block.text,
                newText: block.text,
                oldIndex: parentItem.index,
                newIndex: index,
            });
            return;
        }
        if (parentItem.index !== index) {
            entries.push({
                path: block.path,
                kind: 'moved',
                oldText: block.text,
                newText: block.text,
                oldIndex: parentItem.index,
                newIndex: index,
            });
        }
    });

    parentBlocks.forEach((block, index) => {
        if (seen.has(block.path)) return;
        entries.push({ path: block.path, kind: 'removed', oldText: block.text, oldIndex: index });
    });

    entries.sort((a, b) => {
        const aIndex = a.newIndex ?? a.oldIndex ?? Number.MAX_SAFE_INTEGER;
        const bIndex = b.newIndex ?? b.oldIndex ?? Number.MAX_SAFE_INTEGER;
        return aIndex - bIndex;
    });

    return entries;
}

function PatchList({ patches }: { patches: Patch[] }) {
    if (!patches.length) {
        return (
            <div style={{ padding: '20px 0', color: 'var(--text-faint)', fontSize: 13 }}>
                No explicit patches stored for this branch.
            </div>
        );
    }

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {patches.map(patch => <PatchRow key={patch.id} p={patch} />)}
        </div>
    );
}

function TextChanges({ changes }: { changes: ChangeEntry[] }) {
    if (!changes.length) {
        return (
            <div style={{ padding: '20px 0', color: 'var(--text-faint)', fontSize: 13 }}>
                No text changes compared to parent.
            </div>
        );
    }

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {changes.map(change => {
                if (change.kind === 'added') {
                    return (
                        <div key={`${change.path}-added`} style={{ border: '1px solid color-mix(in srgb, var(--ok) 30%, transparent)', borderRadius: 8, overflow: 'hidden' }}>
                            <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--ok)', padding: '6px 9px', background: 'var(--ok-soft)' }}>
                                + {change.path}
                            </div>
                            <div style={{ padding: '8px 10px', fontSize: 12, lineHeight: 1.55, color: 'var(--text)' }}>{change.newText}</div>
                        </div>
                    );
                }

                if (change.kind === 'removed') {
                    return (
                        <div key={`${change.path}-removed`} style={{ border: '1px solid var(--danger-border)', borderRadius: 8, overflow: 'hidden' }}>
                            <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--danger)', padding: '6px 9px', background: 'var(--danger-soft)' }}>
                                - {change.path}
                            </div>
                            <div style={{ padding: '8px 10px', fontSize: 12, lineHeight: 1.55, color: 'var(--danger)', textDecoration: 'line-through' }}>{change.oldText}</div>
                        </div>
                    );
                }

                if (change.kind === 'moved') {
                    return (
                        <div key={`${change.path}-moved`} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '8px 10px', background: 'var(--panel)' }}>
                            <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>
                                ↕ {change.path} moved from #{(change.oldIndex ?? 0) + 1} to #{(change.newIndex ?? 0) + 1}
                            </div>
                            <div style={{ fontSize: 12, color: 'var(--text)', lineHeight: 1.5 }}>{change.newText}</div>
                        </div>
                    );
                }

                return (
                    <div key={`${change.path}-modified`} style={{ border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
                        <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)', padding: '6px 9px', borderBottom: '1px solid var(--border)' }}>
                            ± {change.path}
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 0 }}>
                            <div style={{ padding: '8px 10px', background: 'var(--danger-soft)', borderRight: '1px solid var(--border)' }}>
                                <div style={{ fontSize: 10, color: 'var(--danger)', marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.08em' }}>Before</div>
                                <div style={{ fontSize: 12, lineHeight: 1.55, color: 'var(--danger)', whiteSpace: 'pre-wrap' }}>{change.oldText}</div>
                            </div>
                            <div style={{ padding: '8px 10px', background: 'var(--ok-soft)' }}>
                                <div style={{ fontSize: 10, color: 'var(--ok)', marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.08em' }}>After</div>
                                <div style={{ fontSize: 12, lineHeight: 1.55, color: 'var(--text)', whiteSpace: 'pre-wrap' }}>{change.newText}</div>
                            </div>
                        </div>
                    </div>
                );
            })}
        </div>
    );
}

export default function DiffViewer({
    patches,
    parentBlocks = [],
    currentBlocks = [],
    inheritedPatches = [],
    ancestorLabel,
}: {
    patches: Patch[];
    parentBlocks?: StructuredBlock[];
    currentBlocks?: StructuredBlock[];
    inheritedPatches?: Patch[];
    ancestorLabel?: string;
}) {
    const [mode, setMode] = useState<'changes' | 'patches'>('changes');
    const [showInherited, setShowInherited] = useState(false);
    const changes = useMemo(() => buildTextChanges(parentBlocks, currentBlocks), [parentBlocks, currentBlocks]);
    const hasInherited = inheritedPatches.length > 0;

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <button
                    className="btn btn-ghost"
                    onClick={() => setMode('changes')}
                    style={{
                        fontSize: 12,
                        borderColor: mode === 'changes' ? 'var(--selected-border)' : 'var(--border)',
                        background: mode === 'changes' ? 'var(--selected-bg)' : 'transparent',
                        color: mode === 'changes' ? 'var(--text)' : 'var(--text-muted)',
                    }}
                >
                    Changes ({changes.length})
                </button>
                <button
                    className="btn btn-ghost"
                    onClick={() => setMode('patches')}
                    style={{
                        fontSize: 12,
                        borderColor: mode === 'patches' ? 'var(--selected-border)' : 'var(--border)',
                        background: mode === 'patches' ? 'var(--selected-bg)' : 'transparent',
                        color: mode === 'patches' ? 'var(--text)' : 'var(--text-muted)',
                    }}
                >
                    Stored patches ({patches.length})
                </button>
            </div>
            {mode === 'changes' ? (
                <TextChanges changes={changes} />
            ) : (
                <div>
                    {hasInherited && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
                            <button
                                className="btn btn-ghost"
                                style={{ fontSize: 11, padding: '2px 8px' }}
                                onClick={() => setShowInherited(value => !value)}
                            >
                                {showInherited ? '▾' : '▸'} Inherited from ancestors ({inheritedPatches.length})
                            </button>
                            {ancestorLabel && (
                                <span style={{ fontSize: 11, color: 'var(--text-faint)' }}>via {ancestorLabel}</span>
                            )}
                        </div>
                    )}

                    {showInherited && hasInherited && (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 18, paddingBottom: 14, borderBottom: '1px dashed var(--border)' }}>
                            {inheritedPatches.map(patch => <PatchRow key={patch.id} p={patch} dim />)}
                        </div>
                    )}

                    <PatchList patches={patches} />
                </div>
            )}
        </div>
    );
}
