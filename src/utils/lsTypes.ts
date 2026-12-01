/**
 * Runtime type guards for Language Server protobuf responses.
 *
 * Replaces `status.userTier || {} as any` patterns with safe,
 * validated wrappers that prevent silent undefined access when
 * the LS response shape changes.
 *
 * Zero external dependencies — manual guards (Zod-lite pattern).
 */

import type { QuotaSummaryBucket, QuotaSummaryGroup } from '../types';

/** Validated LS UserTier — replaces `status.userTier || {} as any` */
export interface SafeUserTier {
    name: string | null;
    id: string | null;
    availableCredits: Array<{ creditType: string; creditAmount: string }>;
}

export function parseUserTier(raw: unknown): SafeUserTier {
    if (!raw || typeof raw !== 'object') {
        return { name: null, id: null, availableCredits: [] };
    }
    const r = raw as Record<string, unknown>;
    return {
        name: typeof r.name === 'string' ? r.name : null,
        id: typeof r.id === 'string' ? r.id : null,
        availableCredits: Array.isArray(r.availableCredits)
            ? (r.availableCredits as any[]).filter(
                (c) => c && typeof c === 'object' && typeof c.creditType === 'string'
            )
            : [],
    };
}

/** Validated LS PlanStatus — replaces `status.planStatus || {} as any` */
export interface SafePlanStatus {
    availablePromptCredits: number | null;
    availableFlowCredits: number | null;
    planInfo: {
        monthlyPromptCredits: number | null;
        monthlyFlowCredits: number | null;
    };
}

export function parsePlanStatus(raw: unknown): SafePlanStatus {
    if (!raw || typeof raw !== 'object') {
        return {
            availablePromptCredits: null,
            availableFlowCredits: null,
            planInfo: { monthlyPromptCredits: null, monthlyFlowCredits: null },
        };
    }
    const r = raw as Record<string, unknown>;
    const pi = (r.planInfo && typeof r.planInfo === 'object')
        ? r.planInfo as Record<string, unknown>
        : {} as Record<string, unknown>;
    return {
        availablePromptCredits: typeof r.availablePromptCredits === 'number'
            ? r.availablePromptCredits : null,
        availableFlowCredits: typeof r.availableFlowCredits === 'number'
            ? r.availableFlowCredits : null,
        planInfo: {
            monthlyPromptCredits: typeof pi.monthlyPromptCredits === 'number'
                ? pi.monthlyPromptCredits : null,
            monthlyFlowCredits: typeof pi.monthlyFlowCredits === 'number'
                ? pi.monthlyFlowCredits : null,
        },
    };
}

const KNOWN_WINDOW_LABELS: Record<string, string> = {
    weekly: 'Weekly',
    '5h': '5-Hour',
    daily: 'Daily',
    '24h': 'Daily',
    monthly: 'Monthly',
    hourly: '1-Hour',
    '1h': '1-Hour',
};

function formatBucketLabel(windowStr?: string, displayName?: string, bucketId?: string): string {
    const w = (windowStr || '').trim();
    const wLower = w.toLowerCase();
    if (wLower) {
        if (KNOWN_WINDOW_LABELS[wLower]) return KNOWN_WINDOW_LABELS[wLower];
        const hourMatch = /^(\d+)h$/.exec(wLower);
        if (hourMatch) return `${hourMatch[1]}-Hour`;
        const dayMatch = /^(\d+)d$/.exec(wLower);
        if (dayMatch) return `${dayMatch[1]}-Day`;
        const minMatch = /^(\d+)m$/.exec(wLower);
        if (minMatch) return `${minMatch[1]}-Min`;
        return w.charAt(0).toUpperCase() + w.slice(1);
    }

    const cleanedName = (displayName || '')
        .replace(/\s*limit\s*remaining$/i, '')
        .replace(/\s*remaining$/i, '')
        .trim();
    return cleanedName || (bucketId || '').trim() || 'Limit';
}

function parseQuotaBucket(raw: unknown): QuotaSummaryBucket | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    if (r.disabled === true) return null;

    const bucketId = typeof r.bucketId === 'string' ? r.bucketId.trim() : '';
    const displayName = typeof r.displayName === 'string' ? r.displayName.trim() : '';
    const description = typeof r.description === 'string' && r.description.trim()
        ? r.description.trim() : undefined;
    const windowStr = typeof r.window === 'string' && r.window.trim()
        ? r.window.trim() : undefined;

    const pct = typeof r.remainingFraction === 'number' && Number.isFinite(r.remainingFraction)
        ? Math.max(0, Math.min(100, Math.round(r.remainingFraction * 100)))
        : null;

    let remainingAmount: string | undefined;
    if (typeof r.remainingAmount === 'string' && r.remainingAmount.trim()) {
        remainingAmount = r.remainingAmount.trim();
    } else if (typeof r.remainingAmount === 'number' && Number.isFinite(r.remainingAmount)) {
        remainingAmount = String(r.remainingAmount);
    }

    if (pct === null && !remainingAmount && !displayName && !bucketId) {
        return null;
    }

    const resetTime = typeof r.resetTime === 'string' ? r.resetTime : '';
    const label = formatBucketLabel(windowStr, displayName, bucketId);

    return {
        bucketId: bucketId || displayName || label,
        label,
        displayName: displayName || label,
        description,
        window: windowStr,
        pct,
        remainingAmount,
        resetTime,
    };
}

/**
 * Validated, tier-agnostic parser for RetrieveUserQuotaSummary (local LS or cloud API).
 * Supports grouped windows (Pro/Ultra) and flat/count-based buckets (Free/other tiers).
 */
export function parseQuotaSummary(raw: unknown): QuotaSummaryGroup[] {
    if (!raw || typeof raw !== 'object') return [];
    const root = raw as Record<string, unknown>;
    const payload = (root.response && typeof root.response === 'object')
        ? root.response as Record<string, unknown>
        : root;

    const groups: QuotaSummaryGroup[] = [];
    const seenBucketIds = new Set<string>();

    if (Array.isArray(payload.groups)) {
        for (const g of payload.groups) {
            if (!g || typeof g !== 'object') continue;
            const gr = g as Record<string, unknown>;
            const rawBuckets = Array.isArray(gr.buckets) ? gr.buckets : [];
            const buckets: QuotaSummaryBucket[] = [];
            for (const b of rawBuckets) {
                const parsed = parseQuotaBucket(b);
                if (!parsed) continue;
                buckets.push(parsed);
                if (parsed.bucketId) seenBucketIds.add(parsed.bucketId);
            }
            if (buckets.length === 0) continue;
            const displayName = typeof gr.displayName === 'string' && gr.displayName.trim()
                ? gr.displayName.trim() : 'Quota Limits';
            const description = typeof gr.description === 'string' && gr.description.trim()
                ? gr.description.trim() : undefined;
            groups.push({ displayName, description, buckets });
        }
    }

    if (Array.isArray(payload.buckets)) {
        const extraBuckets: QuotaSummaryBucket[] = [];
        for (const b of payload.buckets) {
            const parsed = parseQuotaBucket(b);
            if (!parsed) continue;
            if (parsed.bucketId && seenBucketIds.has(parsed.bucketId)) continue;
            extraBuckets.push(parsed);
            if (parsed.bucketId) seenBucketIds.add(parsed.bucketId);
        }
        if (extraBuckets.length > 0) {
            groups.push({
                displayName: groups.length === 0 ? 'Quota Limits' : 'Other Limits',
                buckets: extraBuckets,
            });
        }
    }

    return groups;
}
