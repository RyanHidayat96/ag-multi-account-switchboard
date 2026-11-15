import * as https from 'https';
import { QUOTA_API_ENDPOINTS, LOAD_CODE_ASSIST_ENDPOINTS, MODEL_DISPLAY_NAMES, USER_AGENT } from '../constants';
import { QuotaModel, QuotaResult, HttpError } from '../types';
import { cleanModelDisplayName } from '../shared/helpers';
import { collectBody } from '../utils/http';

export class QuotaApiService {

    /** Timeout for Google Cloud quota API requests */
    private static readonly CLOUD_API_TIMEOUT_MS = 25_000;

    /** Fetch quota for a remote account using its access token */
    async fetchRemoteQuota(accessToken: string): Promise<QuotaResult> {
        // 1. Get tier info and projectId
        const { projectId, tier, tierName } = await this.loadProjectInfo(accessToken);

        // 2. Fetch quota via retrieveUserQuota
        let quotaData: any = null;
        for (const ep of QUOTA_API_ENDPOINTS) {
            try {
                quotaData = await this.postJson(ep, { project: projectId }, accessToken);
                break;
            } catch (e) {
                if (e instanceof HttpError) {
                    if (e.statusCode === 403) {
                        const body = e.responseBody;
                        let msg = 'Access forbidden';
                        let valUrl: string | undefined = undefined;
                        if (body?.error) {
                            const errDetails = body.error.details || [];
                            const errorInfo = errDetails.find((d: any) => d['@type']?.includes('ErrorInfo'));
                            const helpInfo = errDetails.find((d: any) => d['@type']?.includes('Help'));
                            msg = errorInfo?.metadata?.validation_error_message
                                || body.error.message
                                || 'Access forbidden';
                            valUrl = errorInfo?.metadata?.validation_url
                                || helpInfo?.links?.[0]?.url;
                        }
                        return { models: [], tier, tierName, isForbidden: true, isError: false, errorMessage: msg, validationUrl: valUrl };
                    }
                    if (e.statusCode === 401) throw e;
                    if (e.statusCode === 429 || e.statusCode >= 500) continue;
                }
                continue;
            }
        }

        if (!quotaData) {
            return { models: [], tier, tierName, isForbidden: false, isError: true, errorMessage: 'All endpoints exhausted' };
        }

        const models = this.parseBuckets(quotaData.buckets || []);
        return { models, tier, tierName, isForbidden: false, isError: false };
    }

    // --- Private ---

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
     * Parse retrieveUserQuota buckets[] response.
     * Each bucket: { tokenType, modelId, remainingFraction, resetTime? }
     * Shows ALL models — no filtering. Uses display name overrides when available,
     * otherwise auto-humanizes the model slug.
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

            const fraction = bucket.remainingFraction ?? bucket.remaining_fraction ?? 0;
            const percentage = Math.round(fraction * 100);
            let localResetTime = '';
            if (bucket.resetTime) {
                try {
                    localResetTime = new Date(bucket.resetTime).toLocaleString(undefined, {
                        month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
                    });
                } catch { localResetTime = bucket.resetTime; }
            }

            const existing = modelMap.get(displayName);
            if (!existing) {
                modelMap.set(displayName, {
                    name: displayName,
                    percentage,
                    resetTime: localResetTime,
                    resetTimeRaw: bucket.resetTime || '',
                });
            } else {
                existing.percentage = Math.min(existing.percentage, percentage);
                if (!existing.resetTime && localResetTime) {
                    existing.resetTime = localResetTime;
                    existing.resetTimeRaw = bucket.resetTime || '';
                }
            }
        }

        return Array.from(modelMap.values()).sort((a, b) => a.name.localeCompare(b.name));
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
                    'User-Agent': USER_AGENT,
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
