import * as https from 'https';
import {
    FETCH_AVAILABLE_MODELS_ENDPOINTS, QUOTA_API_ENDPOINTS, QUOTA_SUMMARY_ENDPOINTS,
    LOAD_CODE_ASSIST_ENDPOINTS, MODEL_DISPLAY_NAMES, USER_AGENT,
    DEFAULT_LS_VERSION, DEFAULT_AGY_CL,
} from '../constants';
import { QuotaModel, QuotaResult, QuotaSummaryGroup, HttpError } from '../types';
import { cleanModelDisplayName } from '../shared/helpers';
import { collectBody } from '../utils/http';
import { parseQuotaSummary } from '../utils/lsTypes';
import { findLiveHub } from './standaloneAuth';

export class QuotaApiService {

    /** Timeout for Google Cloud quota API requests */
    private static readonly CLOUD_API_TIMEOUT_MS = 25_000;

    /** Fetch quota for a remote account using its access token */
    async fetchRemoteQuota(accessToken: string): Promise<QuotaResult> {
        // 1. Get tier info and projectId
        const { projectId, tier, tierName } = await this.loadProjectInfo(accessToken);

        // 2. Fetch available models + multi-window quota summary in parallel
        const [availRes, quotaGroups] = await Promise.all([
            this.postWithFallback(FETCH_AVAILABLE_MODELS_ENDPOINTS, { project: projectId }, accessToken),
            this.fetchQuotaSummary(projectId, accessToken),
        ]);
        if (availRes.forbidden) {
            return { ...availRes.forbidden, quotaGroups, tier, tierName };
        }
        if (availRes.data?.models) {
            const models = this.parseAvailableModels(availRes.data);
            if (models.length > 0) {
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
            return { models: [], quotaGroups, tier, tierName, isForbidden: false, isError: true, errorMessage: 'All endpoints exhausted' };
        }

        const models = this.parseBuckets(quotaRes.data.buckets || []);
        return { models, quotaGroups, tier, tierName, isForbidden: false, isError: false };
    }

    // --- Private ---

    private async fetchQuotaSummary(projectId: string, accessToken: string): Promise<QuotaSummaryGroup[]> {
        try {
            const res = await this.postWithFallback(
                QUOTA_SUMMARY_ENDPOINTS, { project: projectId }, accessToken,
            );
            if (res.forbidden || !res.data) return [];
            return parseQuotaSummary(res.data);
        } catch {
            return [];
        }
    }

    private async postWithFallback(
        endpoints: string[],
        body: any,
        accessToken: string,
    ): Promise<{ data?: any; forbidden?: Pick<QuotaResult, 'models' | 'isForbidden' | 'isError' | 'errorMessage' | 'validationUrl'> }> {
        for (const ep of endpoints) {
            try {
                const data = await this.postJson(ep, body, accessToken);
                return { data };
            } catch (e) {
                if (e instanceof HttpError) {
                    if (e.statusCode === 403) {
                        const errBody = e.responseBody;
                        let msg = 'Access forbidden';
                        let valUrl: string | undefined = undefined;
                        if (errBody?.error) {
                            const errDetails = errBody.error.details || [];
                            const errorInfo = errDetails.find((d: any) => d['@type']?.includes('ErrorInfo'));
                            const helpInfo = errDetails.find((d: any) => d['@type']?.includes('Help'));
                            msg = errorInfo?.metadata?.validation_error_message
                                || errBody.error.message
                                || 'Access forbidden';
                            valUrl = errorInfo?.metadata?.validation_url
                                || helpInfo?.links?.[0]?.url;
                        }
                        return {
                            forbidden: { models: [], isForbidden: true, isError: false, errorMessage: msg, validationUrl: valUrl },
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

    private async loadProjectInfo(accessToken: string): Promise<{ projectId: string; tier: string | null; tierName: string | null }> {
        let projectId = 'cloudaicompanion-enterprise';
        let tier: string | null = null;
        let tierName: string | null = null;

        for (const ep of LOAD_CODE_ASSIST_ENDPOINTS) {
            try {
                const res = await this.postJson(ep, { metadata: { ideType: 'ANTIGRAVITY' } }, accessToken);
                projectId = res.cloudaicompanionProject || projectId;
                tier = res.paidTier?.id || res.currentTier?.id || null;
                tierName = res.paidTier?.name || res.currentTier?.name || null;
                break;
            } catch (e) {
                if (e instanceof HttpError) {
                    if (e.statusCode === 401) throw e;
                    if (e.statusCode === 429 || e.statusCode >= 500) continue;
                    break;
                }
                continue;
            }
        }

        return { projectId, tier, tierName };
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
