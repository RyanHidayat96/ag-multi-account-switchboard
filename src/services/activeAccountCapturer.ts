/**
 * ActiveAccountCapturer — extracts credentials of the currently active IDE account.
 * 
 * Used for:
 * 1. Auto-capturing the initial active account so it is never lost when the user
 *    switches to a secondary account.
 * 2. Pre-switch safety net: ensures the account being switched AWAY from is safely
 *    saved into TrackedAccounts with valid refresh tokens.
 */

import { getUSS } from '../utils/uss';
import { readFields, extractField, extractStringField } from '../shared/protobuf';
import { dbGet } from '../shared/db';
import { createLogger } from '../utils/logger';
import { readActiveStandaloneToken } from './standaloneAuth';

const log = createLogger('ActiveAccountCapturer');

export interface CapturedAccountData {
    email: string;
    name: string;
    accessToken: string;
    refreshToken: string;
    expiryDateSeconds: number;
}

export class ActiveAccountCapturer {

    /**
     * Attempt to capture the currently active account credentials and profile.
     * @param emailHint optional known email from localData
     * @param nameHint optional known name from localData
     */
    async capture(emailHint?: string, nameHint?: string): Promise<CapturedAccountData | null> {
        try {
            // 1. Get tokens (OS keyring / standalone file first, then USS / DB)
            const tokenInfo = await this.getTokens(emailHint);
            if (!tokenInfo || !tokenInfo.refreshToken) {
                log.warn('Could not extract refresh token for active account');
                return null;
            }

            // 2. Resolve email and name
            let email = emailHint || '';
            let name = nameHint || '';

            if (!email || !name) {
                const profile = await this.getProfile();
                if (!email && profile.email) email = profile.email;
                if (!name && profile.name) name = profile.name;
            }

            if (!email) {
                log.warn('Could not resolve email for active account');
                return null;
            }

            return {
                email,
                name: name || email,
                accessToken: tokenInfo.accessToken,
                refreshToken: tokenInfo.refreshToken,
                expiryDateSeconds: tokenInfo.expiryDateSeconds,
            };
        } catch (err: any) {
            log.warn('Active account capture failed:', err?.message || err);
            return null;
        }
    }

    /**
     * Retrieve active tokens from OS keyring / standalone token file, USS API, or state.vscdb.
     */
    private async getTokens(emailHint?: string): Promise<{ accessToken: string; refreshToken: string; expiryDateSeconds: number } | null> {
        // Strategy A: Active standalone credential (OS keyring → file) — primary in 2.x
        try {
            const standalone = await readActiveStandaloneToken();
            if (standalone?.refreshToken) {
                const emailMatches = !emailHint || !standalone.email
                    || standalone.email.toLowerCase() === emailHint.toLowerCase();
                if (emailMatches) {
                    const parsedExpiry = standalone.expiry ? Math.floor(new Date(standalone.expiry).getTime() / 1000) : NaN;
                    const expiryDateSeconds = Number.isFinite(parsedExpiry) && parsedExpiry > 0
                        ? parsedExpiry
                        : Math.floor(Date.now() / 1000) + 3600;
                    log.info('Tokens captured via standalone credential store');
                    return {
                        accessToken: standalone.accessToken,
                        refreshToken: standalone.refreshToken,
                        expiryDateSeconds,
                    };
                }
                log.warn(`Standalone credential email (${standalone.email}) != hint (${emailHint}) — trying USS/DB`);
            }
        } catch (e: any) {
            log.warn('Standalone token extraction failed:', e?.message);
        }

        // Strategy B: USS API
        try {
            const uss = getUSS();
            if (uss?.OAuthPreferences?.getOAuthTokenInfo) {
                const raw = await uss.OAuthPreferences.getOAuthTokenInfo();
                const parsed = this.parseTokenInfo(raw);
                if (parsed && parsed.refreshToken) {
                    log.info('Tokens captured via USS OAuthPreferences API');
                    return parsed;
                }
            }
        } catch (e: any) {
            log.warn('USS token extraction failed:', e?.message);
        }

        // Strategy B: state.vscdb
        try {
            const dbVal = await dbGet('antigravityUnifiedStateSync.oauthToken');
            if (dbVal) {
                const parsed = this.parseTokenInfo(dbVal);
                if (parsed && parsed.refreshToken) {
                    log.info('Tokens captured via state.vscdb oauthToken key');
                    return parsed;
                }
            }
        } catch (e: any) {
            log.warn('DB token extraction failed:', e?.message);
        }

        return null;
    }

    /**
     * Retrieve profile (email, name) from USS UserStatus
     */
    private async getProfile(): Promise<{ email: string; name: string }> {
        try {
            const uss = getUSS();
            if (uss?.UserStatus?.getUserStatus) {
                const statusBinary = await uss.UserStatus.getUserStatus();
                if (statusBinary) {
                    const bytes = typeof statusBinary === 'string'
                        ? Buffer.from(statusBinary, 'base64')
                        : Buffer.from(statusBinary);
                    const userStatus = extractField(bytes, 1) || bytes;
                    const name = extractStringField(userStatus, 3);
                    const email = extractStringField(userStatus, 7);
                    return { email, name };
                }
            }
        } catch (e: any) {
            log.warn('USS userStatus profile read failed:', e?.message);
        }
        return { email: '', name: '' };
    }

    /**
     * Parse token info from arbitrary input (object, JSON string, or protobuf base64)
     */
    private parseTokenInfo(raw: any): { accessToken: string; refreshToken: string; expiryDateSeconds: number } | null {
        if (!raw) return null;

        // Case 1: JavaScript object (standard USS return type)
        if (typeof raw === 'object' && raw !== null) {
            const at = raw.accessToken || raw.access_token;
            const rt = raw.refreshToken || raw.refresh_token;
            const exp = raw.expiryDateSeconds || raw.expiryDate || raw.expiry_timestamp;
            if (at && rt) {
                return {
                    accessToken: at,
                    refreshToken: rt,
                    expiryDateSeconds: Number(exp) || Math.floor(Date.now() / 1000) + 3600,
                };
            }
        }

        // Case 2: JSON string
        if (typeof raw === 'string') {
            try {
                const obj = JSON.parse(raw);
                const res = this.parseTokenInfo(obj);
                if (res) return res;
            } catch { /* not JSON */ }

            // Case 3: Base64 protobuf string
            try {
                const outerBuf = Buffer.from(raw, 'base64');
                return this.extractFromProtoBuf(outerBuf);
            } catch { /* not protobuf */ }
        }

        return null;
    }

    /**
     * Recursively find and parse the token message inside a USS protobuf structure
     */
    private extractFromProtoBuf(buf: Buffer): { accessToken: string; refreshToken: string; expiryDateSeconds: number } | null {
        const fields = readFields(buf);
        for (const f of fields) {
            if (!f.bytes) continue;
            const str = f.bytes.toString('utf8');

            // Token messages in USS row are base64-encoded strings (field 1 in row)
            if (str.startsWith('Co') || str.startsWith('Cg') || str.length > 50) {
                try {
                    const innerBuf = Buffer.from(str, 'base64');
                    const innerFields = readFields(innerBuf);
                    const at = innerFields.find(i => i.field === 1 && i.wireType === 2 && i.bytes?.toString('utf8').startsWith('ya29.'));
                    const rt = innerFields.find(i => i.field === 3 && i.wireType === 2 && i.bytes?.toString('utf8').startsWith('1//'));
                    if (at?.bytes && rt?.bytes) {
                        let exp = Math.floor(Date.now() / 1000) + 3600;
                        const expField = innerFields.find(i => i.field === 4 && i.wireType === 2);
                        if (expField?.bytes) {
                            const expSub = readFields(expField.bytes);
                            const ts = expSub.find(s => s.field === 1 && s.wireType === 0)?.varint;
                            if (ts) exp = ts;
                        }
                        return {
                            accessToken: at.bytes.toString('utf8'),
                            refreshToken: rt.bytes.toString('utf8'),
                            expiryDateSeconds: exp,
                        };
                    }
                } catch { /* try next */ }
            }

            // Recurse down nested protobuf messages
            const sub = this.extractFromProtoBuf(f.bytes);
            if (sub) return sub;
        }
        return null;
    }
}
