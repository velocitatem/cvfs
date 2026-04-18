'use client';

import { useMemo } from 'react';
import type { Patch, Version } from '@/libs/api';

type PositionedNode = {
    version: Version;
    row: number;
    lane: number;
    depth: number;
    x: number;
    y: number;
    parentRow: number | null;
    parentLane: number | null;
    parentX: number | null;
    parentY: number | null;
    eventTimeMs: number;
    color: string;
    hash: string;
    message: string;
    age: string;
    tag: string;
};

const LANE_COLORS = ['#1f3a5f', '#6d28d9', '#166534', '#c2410c', '#0f766e', '#7f1d1d', '#1d4ed8', '#be185d'];
const ROW_HEIGHT = 72;
const LANE_GAP = 84;
const GRAPH_LEFT = 54;
const GRAPH_RIGHT = 32;
const TOP_PADDING = 56;
const BOTTOM_PADDING = 24;
const TEXT_GAP = 34;
const RIGHT_PADDING = 20;
const MIN_CANVAS_WIDTH = 880;

function toTimestamp(iso: string): number {
    const ts = Date.parse(iso);
    return Number.isNaN(ts) ? 0 : ts;
}

function shortHash(id: string): string {
    const cleaned = id.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    if (cleaned.length >= 7) return cleaned.slice(0, 7);
    return (cleaned + '0000000').slice(0, 7);
}

function pathLabel(path: string): string {
    const cleaned = path
        .replace(/\[[0-9]+\]/g, '')
        .replace(/[._-]+/g, ' ')
        .trim();
    return cleaned || 'content block';
}

function latestPatch(patches: Patch[]): Patch | null {
    if (!patches.length) return null;
    return patches.reduce((latest, patch) => (
        toTimestamp(patch.created_at) > toTimestamp(latest.created_at) ? patch : latest
    ));
}

function describeEvent(version: Version, patch: Patch | null, parent: Version | null): string {
    if (!patch) {
        if (!parent) return 'initialize root branch';
        return `branch from ${parent.branch_name.replace(/[_-]+/g, ' ')}`;
    }

    const verb = ({
        replace_text: 'refine',
        boost_keyword: 'boost',
        reorder_section: 'reorder',
        suppress_block: 'suppress',
    } as Record<string, string>)[patch.operation] ?? patch.operation.replace(/_/g, ' ');

    if (patch.operation === 'boost_keyword' && patch.new_value) {
        return `${verb} keyword ${String(patch.new_value).trim().slice(0, 28)}`;
    }

    return `${verb} ${pathLabel(patch.target_path)}`;
}

function eventTimestamp(version: Version): number {
    const latest = latestPatch(version.patches);
    const fallback = latest?.created_at ?? version.updated_at ?? version.created_at;
    return toTimestamp(fallback);
}

function relativeAge(timestampMs: number): string {
    if (!Number.isFinite(timestampMs) || timestampMs <= 0) return 'unknown';
    const diffMs = Date.now() - timestampMs;
    if (diffMs < 0) return 'just now';
    const minutes = Math.floor(diffMs / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days}d ago`;
    const weeks = Math.floor(days / 7);
    if (weeks < 5) return `${weeks}w ago`;
    const months = Math.floor(days / 30);
    return `${months}mo ago`;
}

function branchTag(branchName: string): string {
    if (/^(main|master|root)$/i.test(branchName.trim())) return 'MAIN';
    return branchName.replace(/_/g, '-').toUpperCase();
}

type BranchTopologyProps = {
    versions: Version[];
    selectedVersionId: string | null;
    onSelect: (versionId: string) => void;
    onCreateBranch?: () => void;
};

export default function BranchTopology({
    versions,
    selectedVersionId,
    onSelect,
    onCreateBranch,
}: BranchTopologyProps) {
    const topology = useMemo(() => {
        if (!versions.length) {
            return {
                branchCount: 0,
                commitCount: 0,
                laneCount: 0,
                nodes: [] as PositionedNode[],
                laneLeads: [] as PositionedNode[],
            };
        }

        const byId = new Map(versions.map(version => [version.id, version]));
        const childrenById = new Map<string, Version[]>();
        const depthById = new Map<string, number>();
        const eventById = new Map(versions.map(version => [version.id, eventTimestamp(version)]));
        const roots: Version[] = [];

        versions.forEach(version => {
            const parentId = version.parent_version_id;
            if (parentId && byId.has(parentId)) {
                const children = childrenById.get(parentId) ?? [];
                children.push(version);
                childrenById.set(parentId, children);
            } else {
                roots.push(version);
            }
        });

        roots.sort((a, b) => toTimestamp(a.created_at) - toTimestamp(b.created_at));
        childrenById.forEach(children => {
            children.sort((a, b) => {
                const eventDiff = (eventById.get(b.id) ?? 0) - (eventById.get(a.id) ?? 0);
                if (eventDiff !== 0) return eventDiff;
                return toTimestamp(a.created_at) - toTimestamp(b.created_at);
            });
        });

        const assignDepth = (version: Version, depth: number) => {
            const existing = depthById.get(version.id);
            if (existing !== undefined && existing >= depth) return;
            depthById.set(version.id, depth);
            const children = childrenById.get(version.id) ?? [];
            children.forEach(child => assignDepth(child, depth + 1));
        };

        roots.forEach(root => assignDepth(root, 0));

        let nextLane = 0;
        const laneById = new Map<string, number>();

        const queue: Version[] = [];

        roots.forEach(root => {
            laneById.set(root.id, nextLane++);
            queue.push(root);
        });

        while (queue.length > 0) {
            const current = queue.shift();
            if (!current) continue;
            const children = childrenById.get(current.id) ?? [];
            children.forEach(child => {
                if (!laneById.has(child.id)) {
                    laneById.set(child.id, nextLane++);
                }
                queue.push(child);
            });
        }

        versions.forEach(version => {
            if (!laneById.has(version.id)) {
                laneById.set(version.id, nextLane++);
            }
            if (!depthById.has(version.id)) {
                depthById.set(version.id, 0);
            }
        });

        const ordered = [...versions].sort((a, b) => {
            const eventDiff = (eventById.get(b.id) ?? 0) - (eventById.get(a.id) ?? 0);
            if (eventDiff !== 0) return eventDiff;

            const depthDiff = (depthById.get(b.id) ?? 0) - (depthById.get(a.id) ?? 0);
            if (depthDiff !== 0) return depthDiff;

            return (laneById.get(a.id) ?? 0) - (laneById.get(b.id) ?? 0);
        });
        const rowById = new Map(ordered.map((version, row) => [version.id, row]));

        const nodes: PositionedNode[] = ordered.map((version, row) => {
            const lane = laneById.get(version.id) ?? 0;
            const depth = depthById.get(version.id) ?? 0;
            const parentId = version.parent_version_id && byId.has(version.parent_version_id)
                ? version.parent_version_id
                : null;
            const parentRow = parentId ? rowById.get(parentId) ?? null : null;
            const parentLane = parentId ? laneById.get(parentId) ?? null : null;
            const latest = latestPatch(version.patches);
            const parent = parentId ? byId.get(parentId) ?? null : null;
            const eventTimeMs = eventById.get(version.id) ?? 0;

            const x = GRAPH_LEFT + lane * LANE_GAP;
            const y = TOP_PADDING + row * ROW_HEIGHT + ROW_HEIGHT / 2;
            const parentX = parentLane !== null ? GRAPH_LEFT + parentLane * LANE_GAP : null;
            const parentY = parentRow !== null ? TOP_PADDING + parentRow * ROW_HEIGHT + ROW_HEIGHT / 2 : null;

            return {
                version,
                row,
                lane,
                depth,
                x,
                y,
                parentRow,
                parentLane,
                parentX,
                parentY,
                eventTimeMs,
                color: LANE_COLORS[lane % LANE_COLORS.length],
                hash: shortHash(version.id),
                message: describeEvent(version, latest, parent),
                age: relativeAge(eventTimeMs),
                tag: branchTag(version.branch_name),
            };
        });

        const laneLeadsByLane = new Map<number, PositionedNode>();
        nodes.forEach(node => {
            const currentLead = laneLeadsByLane.get(node.lane);
            if (!currentLead || node.row < currentLead.row) {
                laneLeadsByLane.set(node.lane, node);
            }
        });

        const laneLeads = [...laneLeadsByLane.values()].sort((a, b) => a.lane - b.lane);
        const laneCount = Math.max(...nodes.map(node => node.lane)) + 1;
        const commitCount = versions.reduce((sum, version) => sum + Math.max(1, version.patches.length), 0);

        return {
            branchCount: versions.length,
            commitCount,
            laneCount,
            nodes,
            laneLeads,
        };
    }, [versions]);

    if (topology.nodes.length === 0) {
        return (
            <div className="topology-shell">
                <div className="topology-header">
                    <div>
                        <h3 className="topology-title">Version Topology</h3>
                        <p className="topology-subtitle">0 branches · 0 commits</p>
                    </div>
                </div>
                <div className="topology-empty">No branches available yet.</div>
            </div>
        );
    }

    const headVersionId = selectedVersionId ?? topology.nodes[0].version.id;
    const graphWidth = GRAPH_LEFT + (topology.laneCount - 1) * LANE_GAP + GRAPH_RIGHT;
    const textStart = graphWidth + TEXT_GAP;
    const canvasWidth = Math.max(MIN_CANVAS_WIDTH, textStart + 520);
    const entryWidth = canvasWidth - textStart - RIGHT_PADDING;
    const canvasHeight = TOP_PADDING + topology.nodes.length * ROW_HEIGHT + BOTTOM_PADDING;

    return (
        <div className="topology-shell">
            <div className="topology-header">
                <div>
                    <h3 className="topology-title">Version Topology</h3>
                    <p className="topology-subtitle">
                        {topology.branchCount} branch{topology.branchCount !== 1 ? 'es' : ''}
                        {' · '}
                        {topology.commitCount} commit{topology.commitCount !== 1 ? 's' : ''}
                    </p>
                </div>
                {onCreateBranch && (
                    <button
                        type="button"
                        className="btn btn-ghost topology-create-btn"
                        onClick={onCreateBranch}
                    >
                        + New branch
                    </button>
                )}
            </div>

            <div className="topology-scroll">
                <div className="topology-canvas" style={{ width: `${canvasWidth}px`, height: `${canvasHeight}px` }}>
                    <svg className="topology-lines" viewBox={`0 0 ${canvasWidth} ${canvasHeight}`} preserveAspectRatio="none" aria-hidden="true">
                        {Array.from({ length: topology.laneCount }).map((_, lane) => {
                            const x = GRAPH_LEFT + lane * LANE_GAP;
                            return (
                                <line
                                    key={`lane-${lane}`}
                                    className="topology-lane-guide"
                                    x1={x}
                                    y1={TOP_PADDING - 30}
                                    x2={x}
                                    y2={canvasHeight - BOTTOM_PADDING + 8}
                                />
                            );
                        })}

                        {topology.nodes.map(node => {
                            if (
                                node.parentRow === null
                                || node.parentLane === null
                                || node.parentX === null
                                || node.parentY === null
                            ) {
                                return null;
                            }

                            const path = node.parentX === node.x
                                ? `M ${node.parentX} ${node.parentY} L ${node.x} ${node.y}`
                                : `M ${node.parentX} ${node.parentY} L ${node.x} ${node.parentY} L ${node.x} ${node.y}`;

                            return (
                                <path
                                    key={`${node.version.id}-edge`}
                                    className="topology-edge"
                                    d={path}
                                    stroke={node.color}
                                />
                            );
                        })}
                    </svg>

                    {topology.laneLeads.map(node => (
                        <span
                            key={`tag-${node.lane}`}
                            className="topology-branch-tag"
                            style={{ left: node.x, top: node.y - 28, color: node.color }}
                        >
                            {node.tag}
                        </span>
                    ))}

                    {topology.nodes.map(node => {
                        const isHead = node.version.id === headVersionId;
                        return (
                            <button
                                key={`${node.version.id}-node`}
                                type="button"
                                className={`topology-node${isHead ? ' topology-node-head' : ''}`}
                                style={{ left: node.x, top: node.y, color: node.color }}
                                onClick={() => onSelect(node.version.id)}
                                aria-label={`Open branch ${node.version.branch_name}`}
                                title={node.version.version_label || node.version.branch_name}
                            />
                        );
                    })}

                    {topology.nodes.map(node => {
                        const isHead = node.version.id === headVersionId;
                        return (
                            <button
                                key={`${node.version.id}-entry`}
                                type="button"
                                className={`topology-entry${isHead ? ' topology-entry-head' : ''}`}
                                style={{ left: textStart, top: node.y - 20, width: entryWidth }}
                                onClick={() => onSelect(node.version.id)}
                            >
                                <span className="topology-hash">{node.hash}</span>
                                {isHead && <span className="topology-head-badge">HEAD</span>}
                                <span className="topology-message">{node.message}</span>
                                <span className="topology-age">{node.age}</span>
                            </button>
                        );
                    })}
                </div>
            </div>
        </div>
    );
}
