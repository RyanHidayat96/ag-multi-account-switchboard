/**
 * AccountCardBuilder — Pure function module for constructing pre-processed account cards.
 * No state, no side effects, easily testable. Renderer does zero logic.
 */

import { AccountQuota, AccountCard, AccountStatusBadge, ModelCard, LocalQuotaData, QuotaSummaryGroup } from '../types';
import { shortModelName, normalizeModelKey, cleanModelDisplayName } from '../shared/helpers';
import { parseUserTier, parsePlanStatus } from '../utils/lsTypes';

/**
 * Deduplicate ModelCards by their clean label, keeping the lowest percentage
 * (bottleneck conservative) and valid resetTime.
 */
export function deduplicateModelCards(items: ModelCard[], selectedModels?: string[]): ModelCard[] {
    const map = new Map<string, ModelCard>();
    for (const item of items) {
        const key = item.label;
        const existing = map.get(key);
        if (!existing) {
            map.set(key, { ...item });
        } else {
            // If any duplicate was selected in status bar, preserve the selected id
            if (selectedModels && selectedModels.includes(item.id) && !selectedModels.includes(existing.id)) {
                existing.id = item.id;
            }
            // Bottle-neck conservative: take lowest percentage
            existing.pct = Math.min(existing.pct, item.pct);
            // Keep first valid resetTime or whichever is available
            if (!existing.resetTime && item.resetTime) {
                existing.resetTime = item.resetTime;
            }
        }
    }
    return Array.from(map.values()).sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Build a normKey → LS label lookup map from local protobuf data.
 * This is the "Rosetta Stone" that bridges LS enum IDs and API keys
 * to a single canonical label.
 *
 * Example map entries:
 *   "claudeopus46thinking" → "Claude Opus 4.6 (Thinking)"
 *   "gemini31prohigh"      → "Gemini 3.1 Pro"
 */
function buildLabelMap(localData: LocalQuotaData | null): Map<string, string> {
    const map = new Map<string, string>();
    const configs = localData?.userStatus?.cascadeModelConfigData?.clientModelConfigs || [];
    for (const m of configs as any[]) {
        const label = m.label;
        if (!label) continue;
        const cleaned = cleanModelDisplayName(label);
        // Index by both raw normalized and cleaned normalized (for matching against tracked API keys)
        map.set(normalizeModelKey(label), cleaned);
        map.set(normalizeModelKey(cleaned), cleaned);
    }
    return map;
}

/**
 * Resolve a tracked API key to the canonical LS label using the label map.
 * Uses exact normKey match first, then startsWith fallback for edge cases
 * like "claude-sonnet-4-6" matching "Claude Sonnet 4.6 (Thinking)".
 */
function resolveLabel(apiKey: string, labelMap: Map<string, string>): string {
    const norm = normalizeModelKey(apiKey);

    // 1. Exact normKey match
    const exact = labelMap.get(norm);
    if (exact) return exact;

    // 2. startsWith fallback: tracked key might be a prefix of LS label
    //    e.g. "claudesonnet46" (from "claude-sonnet-4-6")
    //    vs   "claudesonnet46thinking" (from "Claude Sonnet 4.6 (Thinking)")
    for (const [normLabel, label] of labelMap) {
        if (normLabel.startsWith(norm) || norm.startsWith(normLabel)) {
            return label;
        }
    }

    // 3. No match → fallback to cleanModelDisplayName(shortModelName)
    return cleanModelDisplayName(shortModelName(apiKey));
}

const BLOCKED_REASON_LABELS: Record<string, string> = {
    UNSUPPORTED_LOCATION: 'REGION',
    UNKNOWN_LOCATION: 'REGION',
    RESTRICTED_AGE: 'AGE',
    GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT: 'TOS',
    DASHER_USER: 'WORKSPACE',
    RESTRICTED_DASHER_USER: 'WORKSPACE',
    BYOID_USER: 'WORKSPACE',
};

const REAUTH_ERROR_RE = /invalid_grant|http\s*401|\b401\b|unauthenticated|no tokens found|corrupted token/i;

/**
 * Pure classification for whether an account is ready to use or needs attention.
 * Healthy ready accounts return undefined (no visual clutter).
 */
export function resolveAccountStatusBadge(input: {
    needsVerification?: boolean;
    validationUrl?: string;
    isForbidden?: boolean;
    isError?: boolean;
    missingAicodeScope?: boolean;
    reasonCode?: string;
    errorMessage?: string;
    models: ModelCard[];
    quotaGroups?: QuotaSummaryGroup[];
}): AccountStatusBadge | undefined {
    if (input.needsVerification || input.validationUrl || input.reasonCode === 'VALIDATION_REQUIRED') {
        return {
            kind: 'verify',
            label: 'VERIFY',
            detail: input.errorMessage || 'Verification required',
        };
    }

    if (input.isError && REAUTH_ERROR_RE.test(input.errorMessage || '')) {
        return {
            kind: 'reauth',
            label: 'RE-LOGIN',
            detail: 'Token expired or revoked — re-login required',
        };
    }

    if (input.missingAicodeScope) {
        return {
            kind: 'scope',
            label: 'NO SCOPE',
            detail: 'Missing aicode scope — re-login required to switch',
        };
    }

    if (input.isForbidden) {
        const reason = (input.reasonCode || '').trim().toUpperCase();
        return {
            kind: 'blocked',
            label: BLOCKED_REASON_LABELS[reason] || 'BLOCKED',
            detail: input.errorMessage || 'Account not eligible for Antigravity',
        };
    }

    if (input.isError) {
        return {
            kind: 'error',
            label: 'ERROR',
            detail: input.errorMessage || 'Connection error',
        };
    }

    const numericBuckets: number[] = [];
    for (const g of (input.quotaGroups || [])) {
        for (const b of (g.buckets || [])) {
            if (typeof b.pct === 'number') numericBuckets.push(b.pct);
        }
    }

    const allModelsExhausted = input.models.length > 0 && input.models.every(m => m.pct <= 0);
    const allBucketsExhausted = input.models.length === 0 && numericBuckets.length > 0 && numericBuckets.every(p => p <= 0);
    if (allModelsExhausted || allBucketsExhausted) {
        return {
            kind: 'exhausted',
            label: 'LIMIT',
            detail: 'All model quotas at 0% until reset',
        };
    }

    return undefined;
}

export function buildAccountCards(
    localData: LocalQuotaData | null,
    trackedQuotas: AccountQuota[],
    activeEmailRaw: string,
    switchActive: boolean,
    selectedModels: string[],
): AccountCard[] {
    const activeEmail = (activeEmailRaw || '').toLowerCase();
    const cards: AccountCard[] = [];

    // Build label map from local LS data (Rosetta Stone for cross-source pin matching)
    const labelMap = buildLabelMap(localData);

    const status = localData?.userStatus;
    const localEmail = (status?.email || '').toLowerCase();

    if (status) {
        const rawModels = (status.cascadeModelConfigData?.clientModelConfigs || [])
            .filter((m: any) => m.quotaInfo && !m.disabled)
            .sort((a: any, b: any) => (a.label || '').localeCompare(b.label || ''));

        const unmergedModels: ModelCard[] = rawModels.map((m: any) => ({
            id: m.modelOrAlias?.model || m.label,
            label: cleanModelDisplayName(m.label || shortModelName(m.modelOrAlias?.model)),
            pct: m.quotaInfo.remainingFraction !== undefined
                ? Math.max(0, Math.min(100, Math.round(m.quotaInfo.remainingFraction * 100)))
                : 0,
            resetTime: m.quotaInfo.resetTime || '',
            isLocal: true,
        }));

        const models = deduplicateModelCards(unmergedModels, selectedModels);

        const bottleneckModel = models.length > 0 ? models.reduce((a, b) => a.pct < b.pct ? a : b) : null;
        const userTier = parseUserTier(status.userTier);
        const planStatus = parsePlanStatus(status.planStatus);
        const aiCredits = userTier.availableCredits.find(c => c.creditType === 'GOOGLE_ONE_AI');

        // Intent email ≠ LS email → switch in progress, LS hasn't adopted new identity yet
        const isTransitioning = !!(
            activeEmail && localEmail &&
            activeEmail !== localEmail &&
            switchActive
        );

        const matchingTracked = trackedQuotas.find(
            t => (t.account.email || '').toLowerCase() === localEmail
        );

        const localQuotaGroups = (localData?.quotaGroups && localData.quotaGroups.length > 0)
            ? localData.quotaGroups
            : (matchingTracked?.quotaGroups || []);
        const localBadge = resolveAccountStatusBadge({
            missingAicodeScope: matchingTracked?.missingAicodeScope,
            models,
            quotaGroups: localQuotaGroups,
        });

        cards.push({
            email: status.email || 'active-local',
            name: matchingTracked?.account.name || status.name,
            trackingId: matchingTracked?.account.id,
            isActive: !activeEmail || activeEmail === localEmail,
            isTransitioning,
            pendingEmail: isTransitioning ? activeEmailRaw : undefined,
            models,
            quotaGroups: localQuotaGroups,
            bottleneck: bottleneckModel,
            tierName: userTier.name,
            tierId: userTier.id,
            aiCredits: aiCredits ? parseInt(aiCredits.creditAmount, 10) : null,
            promptCredits: planStatus.availablePromptCredits,
            promptCreditsMax: planStatus.planInfo.monthlyPromptCredits,
            flowCredits: planStatus.availableFlowCredits,
            flowCreditsMax: planStatus.planInfo.monthlyFlowCredits,
            resetTime: bottleneckModel?.resetTime || models[0]?.resetTime || '',
            isError: false,
            statusBadge: localBadge,
            selectedModels,
            isLocal: true,
        });
    }

    // Dedup: skip tracked account if its email matches local card (local has richer data).
    // During switch A→B: local=A(stale), tracked A must still be deduped.
    const dedupEmail = localEmail || '';

    for (const trackedQuota of trackedQuotas) {
        const trackedEmail = (trackedQuota.account.email || '').toLowerCase();
        if (dedupEmail && trackedEmail === dedupEmail) continue;

        const unmergedTracked: ModelCard[] = (trackedQuota.models || []).map(m => ({
            id: m.name,
            label: cleanModelDisplayName(resolveLabel(m.name, labelMap)),
            pct: m.percentage || 0,
            resetTime: m.resetTimeRaw || m.resetTime || '',
            isLocal: false,
        }));

        const models = deduplicateModelCards(unmergedTracked);

        const bottleneckModel = models.length > 0 ? models.reduce((a, b) => a.pct < b.pct ? a : b) : null;

        const needsVerify = !!(trackedQuota.needsVerification || trackedQuota.validationUrl);
        const remoteErrorMsg = trackedQuota.errorMessage || (trackedQuota.isForbidden ? 'Access forbidden' : '');
        const remoteBadge = resolveAccountStatusBadge({
            needsVerification: needsVerify,
            validationUrl: trackedQuota.validationUrl,
            isForbidden: trackedQuota.isForbidden,
            isError: trackedQuota.isError,
            missingAicodeScope: trackedQuota.missingAicodeScope,
            reasonCode: trackedQuota.reasonCode,
            errorMessage: remoteErrorMsg,
            models,
            quotaGroups: trackedQuota.quotaGroups || [],
        });

        cards.push({
            email: trackedQuota.account.email || 'Unknown',
            name: trackedQuota.account.name,
            isActive: !!(activeEmail && activeEmail === trackedEmail),
            trackingId: trackedQuota.account.id,
            models,
            quotaGroups: trackedQuota.quotaGroups || [],
            bottleneck: bottleneckModel,
            tierName: trackedQuota.tierName || trackedQuota.tier || null,
            resetTime: bottleneckModel?.resetTime || '',
            isError: trackedQuota.isError || trackedQuota.isForbidden,
            needsVerification: needsVerify,
            statusBadge: remoteBadge,
            errorMessage: remoteErrorMsg,
            validationUrl: trackedQuota.validationUrl,
            learnMoreUrl: trackedQuota.learnMoreUrl,
            selectedModels: [],
            isLocal: false,
            aiCredits: null,
            promptCredits: null,
            promptCreditsMax: null,
            flowCredits: null,
            flowCreditsMax: null,
        });
    }

    cards.sort((a, b) => (a.isActive ? 0 : 1) - (b.isActive ? 0 : 1));
    return cards;
}
