import * as https from 'https';
import {
    FETCH_AVAILABLE_MODELS_ENDPOINTS, QUOTA_API_ENDPOINTS, QUOTA_SUMMARY_ENDPOINTS,
    LOAD_CODE_ASSIST_ENDPOINTS, MODEL_DISPLAY_NAMES, USER_AGENT,
    DEFAULT_LS_VERSION, DEFAULT_AGY_CL,
} from '../constants';
import { QuotaModel, QuotaResult, QuotaSummaryGroup, AccountEligibility, HttpError } from '../types';
import { cleanModelDisplayName } from '../shared/helpers';
import { collectBody } from '../utils/http';
import { parseQuotaSummary } from '../utils/lsTypes';
import { findLiveHub } from './standaloneAuth';

function sanitizeHttpsUrl(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return /^https:\/\//i.test(trimmed) ? trimmed : undefined;
}

export interface RpcValidationInfo {
    message?: string;
    reasonCode?: string;
    validationUrl?: string;
    learnMoreUrl?: string;
    needsVerification: boolean;
}

export function extractValidationFromRpcError(errObj: any): RpcValidationInfo {
    const errDetails: any[] = Array.isArray(errObj?.details) ? errObj.details : [];
    const errorInfo = errDetails.find((d: any) => typeof d?.['@type'] === 'string' && d['@type'].includes('ErrorInfo'));
    const helpInfo = errDetails.find((d: any) => typeof d?.['@type'] === 'string' && d['@type'].includes('Help'));

    const meta = errorInfo?.metadata && typeof errorInfo.metadata === 'object' ? errorInfo.metadata : {};
    const reasonCode = typeof errorInfo?.reason === 'string' && errorInfo.reason.trim()
        ? errorInfo.reason.trim()
        : undefined;

    let validationUrl = sanitizeHttpsUrl(meta.validation_url ?? meta.validationUrl);
    let learnMoreUrl = sanitizeHttpsUrl(meta.validation_learn_more_url ?? meta.validationLearnMoreUrl);

    const links: any[] = Array.isArray(helpInfo?.links) ? helpInfo.links : [];
    if (!validationUrl && links.length > 0) {
        const verifyLink = links.find((l: any) => /verif|validat/i.test(String(l?.description || ''))) || links[0];
        validationUrl = sanitizeHttpsUrl(verifyLink?.url);
    }
    if (!learnMoreUrl && links.length > 0) {
        const faqLink = links.find((l: any) => {
            const url = sanitizeHttpsUrl(l?.url);
            return !!url && url !== validationUrl && /faq|learn|help/i.test(String(l?.description || ''));
        }) || links.find((l: any) => {
            const url = sanitizeHttpsUrl(l?.url);
            return !!url && url !== validationUrl;
        });
        learnMoreUrl = sanitizeHttpsUrl(faqLink?.url);
    }

    const rawMsg = meta.validation_error_message ?? meta.validationErrorMessage ?? errObj?.message;
    const message = typeof rawMsg === 'string' && rawMsg.trim() ? rawMsg.trim() : undefined;
    const needsVerification = reasonCode === 'VALIDATION_REQUIRED' || !!validationUrl;

    return { message, reasonCode, validationUrl, learnMoreUrl, needsVerification };
}

export function parseLoadCodeAssistEligibility(res: any): {
    projectId: string;
    tier: string | null;
    tierName: string | null;
    hasProjectId: boolean;
    eligibility: AccountEligibility;
} {
    const rawProjectId = typeof res?.cloudaicompanionProject === 'string' ? res.cloudaicompanionProject.trim() : '';
    const hasProjectId = !!rawProjectId;
    const tier: string | null = res?.paidTier?.id || res?.currentTier?.id || null;
    const tierName: string | null = res?.paidTier?.name || res?.currentTier?.name || null;

    const pve = res?.projectValidationError;
    if (pve && typeof pve === 'object' && (
        pve.message ||
        (typeof pve.code === 'number' && pve.code !== 0) ||
        (Array.isArray(pve.details) && pve.details.length > 0)
    )) {
        const parsed = extractValidationFromRpcError(pve);
        return {
            projectId: rawProjectId,
            tier,
            tierName,
            hasProjectId,
            eligibility: {
                eligible: false,
                needsVerification: parsed.needsVerification,
                reasonCode: parsed.reasonCode,
                message: parsed.message || 'Further action is required to use Antigravity',
                validationUrl: parsed.validationUrl,
                learnMoreUrl: parsed.learnMoreUrl,
            },
        };
    }

    const rawIneligible: any[] = Array.isArray(res?.ineligibleTiers) ? res.ineligibleTiers : [];
    if (rawIneligible.length > 0) {
        const normalized = rawIneligible
            .filter((t: any) => t && typeof t === 'object')
            .map((t: any) => ({
                reasonCode: typeof (t.reasonCode ?? t.reason_code) === 'string'
                    ? String(t.reasonCode ?? t.reason_code).trim()
                    : undefined,
                reasonMessage: typeof (t.reasonMessage ?? t.reason_message) === 'string'
                    ? String(t.reasonMessage ?? t.reason_message).trim()
                    : undefined,
                validationErrorMessage: typeof (t.validationErrorMessage ?? t.validation_error_message) === 'string'
                    ? String(t.validationErrorMessage ?? t.validation_error_message).trim()
                    : undefined,
                validationUrl: sanitizeHttpsUrl(t.validationUrl ?? t.validation_url),
                learnMoreUrl: sanitizeHttpsUrl(t.validationLearnMoreUrl ?? t.validation_learn_more_url),
            }));

        const validationEntry = normalized.find(t => t.reasonCode === 'VALIDATION_REQUIRED' || !!t.validationUrl);
        const hasActiveTier = !!(res?.currentTier || res?.paidTier);
        const hasExplicitValidation = !!(
            validationEntry && (validationEntry.reasonCode === 'VALIDATION_REQUIRED' || !!validationEntry.validationUrl)
        );
        const blocked = (!hasActiveTier && normalized.length > 0) || hasExplicitValidation;

        if (blocked && normalized.length > 0) {
            const entry = validationEntry || normalized[0];
            return {
                projectId: rawProjectId,
                tier,
                tierName,
                hasProjectId,
                eligibility: {
                    eligible: false,
                    needsVerification: entry.reasonCode === 'VALIDATION_REQUIRED' || !!entry.validationUrl,
                    reasonCode: entry.reasonCode,
                    message: entry.validationErrorMessage || entry.reasonMessage || 'Further action is required to use Antigravity',
                    validationUrl: entry.validationUrl,
                    learnMoreUrl: entry.learnMoreUrl,
                },
            };
        }
    }

    return {
        projectId: rawProjectId,
        tier,
        tierName,
        hasProjectId,
        eligibility: { eligible: true, needsVerification: false },
    };
}

export class QuotaApiService {

    /** Timeout for Google Cloud quota API requests */
    private static readonly CLOUD_API_TIMEOUT_MS = 25_000;

    /** Check whether an account can use Antigravity or is blocked by Google verification */
    async checkAccountEligibility(accessToken: string): Promise<AccountEligibility> {
        try {
            const info = await this.loadProjectInfo(accessToken);
            if (!info.eligibility.eligible) {
                return info.eligibility;
            }
            const summaryRes = await this.fetchQuotaSummary(
                info.projectId || 'cloudaicompanion-enterprise',
                accessToken,
            );
            if (summaryRes.forbidden) {
                return {
                    eligible: false,
                    needsVerification: !!summaryRes.forbidden.needsVerification,
                    reasonCode: summaryRes.forbidden.reasonCode
                        || (summaryRes.forbidden.needsVerification ? 'VALIDATION_REQUIRED' : undefined),
                    message: summaryRes.forbidden.errorMessage,
                    validationUrl: summaryRes.forbidden.validationUrl,
                    learnMoreUrl: summaryRes.forbidden.learnMoreUrl,
                };
            }
            if (!info.tier && !info.hasProjectId) {
                const probe = await this.postWithFallback(
                    FETCH_AVAILABLE_MODELS_ENDPOINTS,
                    { project: info.projectId || 'cloudaicompanion-enterprise' },
                    accessToken,
                );
                if (probe.forbidden) {
                    return {
                        eligible: false,
                        needsVerification: !!probe.forbidden.needsVerification,
                        reasonCode: probe.forbidden.reasonCode
                            || (probe.forbidden.needsVerification ? 'VALIDATION_REQUIRED' : undefined),
                        message: probe.forbidden.errorMessage,
                        validationUrl: probe.forbidden.validationUrl,
                        learnMoreUrl: probe.forbidden.learnMoreUrl,
                    };
                }
            }
            return { eligible: true, needsVerification: false };
        } catch {
            // Fail open on transient network failures so switching isn't blocked by brief glitches
            return { eligible: true, needsVerification: false };
        }
    }

    /** Fetch quota for a remote account using its access token */
    async fetchRemoteQuota(accessToken: string): Promise<QuotaResult> {
        // 1. Get tier info, projectId, and eligibility
        const { projectId, tier, tierName, eligibility } = await this.loadProjectInfo(accessToken);
        if (!eligibility.eligible) {
            return {
                models: [],
                quotaGroups: [],
                tier,
                tierName,
                isForbidden: true,
                needsVerification: eligibility.needsVerification,
                reasonCode: eligibility.reasonCode,
                isError: false,
                errorMessage: eligibility.message || 'Account verification required',
                validationUrl: eligibility.validationUrl,
                learnMoreUrl: eligibility.learnMoreUrl,
            };
        }

        // 2. Fetch available models + multi-window quota summary in parallel
        const [availRes, summaryRes] = await Promise.all([
            this.postWithFallback(FETCH_AVAILABLE_MODELS_ENDPOINTS, { project: projectId }, accessToken),
            this.fetchQuotaSummary(projectId, accessToken),
        ]);
        const quotaGroups = summaryRes.quotaGroups;
        const summaryForbidden = summaryRes.forbidden;
        if (availRes.forbidden) {
            return { ...availRes.forbidden, quotaGroups, tier, tierName };
        }
        if (availRes.data?.models) {
            const models = this.parseAvailableModels(availRes.data);
            if (models.length > 0) {
                if (summaryForbidden) {
                    return {
                        models,
                        quotaGroups,
                        tier,
                        tierName,
                        isForbidden: true,
                        needsVerification: summaryForbidden.needsVerification,
                        reasonCode: summaryForbidden.reasonCode,
                        isError: false,
                        errorMessage: summaryForbidden.errorMessage,
                        validationUrl: summaryForbidden.validationUrl,
                        learnMoreUrl: summaryForbidden.learnMoreUrl,
                    };
                }
                return { models, quotaGroups, tier, tierName, isForbidden: false, isError: false };
            }
        }

        // 3. Fallback: retrieveUserQuota raw buckets
        const quotaRes = await this.postWithFallback(
            QUOTA_API_ENDPOINTS, { project: projectId }, accessToken,
        );
        if (quotaRes.forbidden) {
            return { ...quotaRes.forbidden, quotaGroups, tier, tierName };
        }
        if (!quotaRes.data) {
            if (summaryForbidden) {
                return { ...summaryForbidden, quotaGroups, tier, tierName };
            }
            return { models: [], quotaGroups, tier, tierName, isForbidden: false, isError: true, errorMessage: 'All endpoints exhausted' };
        }

        const models = this.parseBuckets(quotaRes.data.buckets || []);
        if (summaryForbidden) {
            return {
                models,
                quotaGroups,
                tier,
                tierName,
                isForbidden: true,
                needsVerification: summaryForbidden.needsVerification,
                reasonCode: summaryForbidden.reasonCode,
                isError: false,
                errorMessage: summaryForbidden.errorMessage,
                validationUrl: summaryForbidden.validationUrl,
                learnMoreUrl: summaryForbidden.learnMoreUrl,
            };
        }
        return { models, quotaGroups, tier, tierName, isForbidden: false, isError: false };
    }

    // --- Private ---

    private async fetchQuotaSummary(projectId: string, accessToken: string): Promise<{
        quotaGroups: QuotaSummaryGroup[];
        forbidden?: Pick<QuotaResult, 'models' | 'isForbidden' | 'needsVerification' | 'reasonCode' | 'isError' | 'errorMessage' | 'validationUrl' | 'learnMoreUrl'>;
    }> {
        try {
            const res = await this.postWithFallback(
                QUOTA_SUMMARY_ENDPOINTS, { project: projectId }, accessToken,
            );
            if (res.forbidden) {
                return { quotaGroups: [], forbidden: res.forbidden };
            }
            if (!res.data) return { quotaGroups: [] };
            return { quotaGroups: parseQuotaSummary(res.data) };
        } catch {
            return { quotaGroups: [] };
        }
    }

    private async postWithFallback(
        endpoints: string[],
        body: any,
        accessToken: string,
    ): Promise<{ data?: any; forbidden?: Pick<QuotaResult, 'models' | 'isForbidden' | 'needsVerification' | 'reasonCode' | 'isError' | 'errorMessage' | 'validationUrl' | 'learnMoreUrl'> }> {
        for (const ep of endpoints) {
            try {
                const data = await this.postJson(ep, body, accessToken);
                return { data };
            } catch (e) {
                if (e instanceof HttpError) {
                    if (e.statusCode === 403) {
                        const extracted = extractValidationFromRpcError(e.responseBody?.error);
                        return {
                            forbidden: {
                                models: [],
                                isForbidden: true,
                                needsVerification: extracted.needsVerification,
                                reasonCode: extracted.reasonCode,
                                isError: false,
                                errorMessage: extracted.message || 'Access forbidden',
                                validationUrl: extracted.validationUrl,
                                learnMoreUrl: extracted.learnMoreUrl,
                            },
                        };
                    }
                    if (e.statusCode === 401) throw e;
                    if (e.statusCode === 429 || e.statusCode >= 500) continue;
                }
                continue;
            }
        }
        return {};
    }

    private async loadProjectInfo(accessToken: string): Promise<{
        projectId: string;
        tier: string | null;
        tierName: string | null;
        hasProjectId: boolean;
        eligibility: AccountEligibility;
    }> {
        for (const ep of LOAD_CODE_ASSIST_ENDPOINTS) {
            try {
                const res = await this.postJson(
                    ep,
                    { metadata: { ideType: 'ANTIGRAVITY' }, mode: 'FULL_ELIGIBILITY_CHECK' },
                    accessToken,
                );
                const parsed = parseLoadCodeAssistEligibility(res);
                return {
                    projectId: parsed.projectId || (parsed.eligibility.eligible ? 'cloudaicompanion-enterprise' : ''),
                    tier: parsed.tier,
                    tierName: parsed.tierName,
                    hasProjectId: parsed.hasProjectId,
                    eligibility: parsed.eligibility,
                };
            } catch (e) {
                if (e instanceof HttpError) {
                    if (e.statusCode === 401) throw e;
                    if (e.statusCode === 403) {
                        const extracted = extractValidationFromRpcError(e.responseBody?.error);
                        return {
                            projectId: '',
                            tier: null,
                            tierName: null,
                            hasProjectId: false,
                            eligibility: {
                                eligible: false,
                                needsVerification: extracted.needsVerification,
                                reasonCode: extracted.reasonCode,
                                message: extracted.message || 'Further action is required to use Antigravity',
                                validationUrl: extracted.validationUrl,
                                learnMoreUrl: extracted.learnMoreUrl,
                            },
                        };
                    }
                    if (e.statusCode === 429 || e.statusCode >= 500) continue;
                    break;
                }
                continue;
            }
        }

        return {
            projectId: 'cloudaicompanion-enterprise',
            tier: null,
            tierName: null,
            hasProjectId: false,
            eligibility: { eligible: true, needsVerification: false },
        };
    }

    /**
     * Parse fetchAvailableModels response, filtering to models listed in
     * agentModelSorts (the exact models shown in Antigravity's chat model picker).
     */
    private parseAvailableModels(data: any): QuotaModel[] {
        const modelsObj: Record<string, any> = data.models || {};
        const sortIds: string[] = [];
        for (const sort of (data.agentModelSorts || [])) {
            for (const group of (sort.groups || [])) {
                for (const id of (group.modelIds || [])) {
                    if (id && !sortIds.includes(id)) sortIds.push(id);
                }
            }
        }

        const targetIds = sortIds.length > 0
            ? sortIds
            : Object.keys(modelsObj).filter(id => !id.startsWith('tab_') && modelsObj[id]?.recommended);

        const modelMap = new Map<string, QuotaModel>();
        for (const modelId of targetIds) {
            const m = modelsObj[modelId];
            if (!m || m.disabled || !m.quotaInfo) continue;

            const cleanId = modelId.split('/').pop()!;
            const rawDisplayName = m.displayName
                || MODEL_DISPLAY_NAMES[cleanId]
                || MODEL_DISPLAY_NAMES[modelId]
                || QuotaApiService.humanizeModelId(cleanId);
            const displayName = cleanModelDisplayName(rawDisplayName);
            this.upsertQuotaEntry(
                modelMap,
                displayName,
                m.quotaInfo.remainingFraction ?? 0,
                m.quotaInfo.resetTime || '',
            );
        }

        return Array.from(modelMap.values()).sort((a, b) => a.name.localeCompare(b.name));
    }

    /**
     * Parse retrieveUserQuota buckets[] response (fallback when fetchAvailableModels
     * has no model list).
     */
    private parseBuckets(buckets: any[]): QuotaModel[] {
        const modelMap = new Map<string, QuotaModel>();

        for (const bucket of buckets) {
            const modelId = bucket.modelId || bucket.model_id || '';
            if (!modelId) continue;

            const cleanId = modelId.split('/').pop()!;
            const rawDisplayName = MODEL_DISPLAY_NAMES[cleanId]
                || MODEL_DISPLAY_NAMES[modelId]
                || QuotaApiService.humanizeModelId(cleanId);
            const displayName = cleanModelDisplayName(rawDisplayName);
            this.upsertQuotaEntry(
                modelMap,
                displayName,
                bucket.remainingFraction ?? bucket.remaining_fraction ?? 0,
                bucket.resetTime || '',
            );
        }

        return Array.from(modelMap.values()).sort((a, b) => a.name.localeCompare(b.name));
    }

    private upsertQuotaEntry(
        modelMap: Map<string, QuotaModel>,
        displayName: string,
        fraction: number,
        resetTimeRaw: string,
    ): void {
        const percentage = Math.round(fraction * 100);
        let localResetTime = '';
        if (resetTimeRaw) {
            try {
                localResetTime = new Date(resetTimeRaw).toLocaleString(undefined, {
                    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
                });
            } catch { localResetTime = resetTimeRaw; }
        }

        const existing = modelMap.get(displayName);
        if (!existing) {
            modelMap.set(displayName, {
                name: displayName,
                percentage,
                resetTime: localResetTime,
                resetTimeRaw,
            });
        } else {
            existing.percentage = Math.min(existing.percentage, percentage);
            if (!existing.resetTime && localResetTime) {
                existing.resetTime = localResetTime;
                existing.resetTimeRaw = resetTimeRaw;
            }
        }
    }

    /**
     * Auto-humanize a model slug: 'gemini-3.1-pro-high' → 'Gemini 3.1 Pro'
     * Sub-tier qualifiers (high, low, medium, lite, extra) are stripped cleanly.
     */
    private static humanizeModelId(slug: string): string {
        const VARIANT_QUALIFIERS = new Set(['high', 'low', 'medium', 'fast', 'thinking', 'lite', 'extra', 'experimental', 'preview']);
        const ACRONYMS = new Set(['gpt', 'oss', 'llm', 'tts', 'api']);
        const parts = slug.split('-');
        let variant = '';
        if (parts.length > 1 && VARIANT_QUALIFIERS.has(parts[parts.length - 1].toLowerCase())) {
            const last = parts[parts.length - 1].toLowerCase();
            if (['high', 'low', 'medium', 'lite', 'extra'].includes(last)) {
                while (parts.length > 1 && ['high', 'low', 'medium', 'lite', 'extra'].includes(parts[parts.length - 1].toLowerCase())) {
                    parts.pop();
                }
            } else {
                variant = parts.pop()!;
            }
        }
        const base = parts.map(p => {
            if (ACRONYMS.has(p.toLowerCase())) return p.toUpperCase();
            return p.charAt(0).toUpperCase() + p.slice(1);
        }).join(' ');
        return variant ? `${base} (${variant.charAt(0).toUpperCase() + variant.slice(1)})` : base;
    }

    private buildUserAgent(): string {
        const ver = findLiveHub()?.lsVersion || DEFAULT_LS_VERSION;
        const osType = process.platform === 'win32' ? 'windows' : process.platform;
        const arch = process.arch === 'x64' ? 'amd64' : process.arch;
        return `antigravity/hub/${ver} (aidev_client; os_type=${osType}; arch=${arch}; cl=${DEFAULT_AGY_CL})`;
    }

    private postJson(endpoint: string, body: any, accessToken: string): Promise<any> {
        return new Promise((resolve, reject) => {
            const bodyStr = JSON.stringify(body);
            const parsed = new URL(endpoint);
            const req = https.request({
                hostname: parsed.hostname,
                path: parsed.pathname + parsed.search,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(bodyStr),
                    'Authorization': `Bearer ${accessToken}`,
                    'User-Agent': this.buildUserAgent() || USER_AGENT,
                    'Accept': 'application/json',
                },
                timeout: QuotaApiService.CLOUD_API_TIMEOUT_MS,
            }, async (res) => {
                try {
                    const { status, body: data } = await collectBody(res);
                    if (status >= 200 && status < 300) {
                        try { resolve(JSON.parse(data)); } catch { resolve(data); }
                    } else {
                        let parsedError: any = null;
                        try { parsedError = JSON.parse(data); } catch {}
                        reject(new HttpError(status, `HTTP ${status}: ${data.substring(0, 200)}`, parsedError));
                    }
                } catch (e) { reject(e); }
            });
            req.on('error', reject);
            req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });
            req.write(bodyStr);
            req.end();
        });
    }
}
