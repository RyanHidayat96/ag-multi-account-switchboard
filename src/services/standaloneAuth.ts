/**
 * StandaloneAuthService — writes the credential file that the Antigravity hub
 * ACTUALLY reads, and restarts the hub so it picks the new account up.
 * ═══════════════════════════════════════════════════════════════════════════
 * WHY THIS EXISTS (verified empirically on Antigravity 2.x / lsVersion 2.32.0):
 *
 *   Before the 2.x update the auth/RPC provider was
 *   `language_server_windows_x64.exe`. Credentials were pushed over USS and the
 *   LS adopted them via the `registerGdmUser` RPC, which is how the old switch
 *   flow worked.
 *
 *   After the update the provider is
 *       agy.exe --hub --hub-port=<p> --app_data_dir=antigravity --csrf_token=<t>
 *   and it reads its OAuth credential ONCE at startup from
 *       ~/.gemini/jetski-standalone-oauth-token
 *
 *   SCHEMA (verified on the 2.x hub binary by reading its struct tags):
 *       { "token": { "access_token": "...", "token_type": "Bearer",
 *                    "refresh_token": "...", "expiry": "<RFC3339>Z" },
 *         "aicode_scope_sign_out_attempted_at": 0 }
 *   The old FLAT document ({"access_token":...}) silently unmarshals into a nil
 *   Token — Go ignores unknown fields and never errors — so the hub reports
 *   "You are not logged into Antigravity" while the IDE UI still shows the
 *   stale account from state.vscdb/USS. That divergence was the real reason a
 *   switch appeared to do nothing after the update.
 *
 *   Facts proven by experiment:
 *     • The hub never watches that file. Rewriting it mid-run changes nothing
 *       (log line count + identity RPC both unchanged) — a restart is required.
 *     • `refresh_token` MUST be non-empty. With `access_token` only, the hub
 *       reports "not authenticated"; with both it reports "Auth succeeded".
 *     • `aicode_scope_sign_out_attempted_at` must be RESET to 0 — a non-zero
 *       marker makes the hub's heal/refresh path skip the refresh entirely.
 *     • USS / registerGdmUser / handleAuthRefresh no longer affect which
 *       account the hub serves. That is why a switch appeared to do nothing.
 *     • On restart the IDE respawns the hub itself and publishes the new
 *       endpoint in ~/.gemini/antigravity/daemon/hub_<httpPort>.json
 *       ({ pid, httpPort, httpsPort, csrfToken, lsVersion }).
 *
 * ⇒ A switch needs BOTH: (1) write the token file, (2) restart the hub.
 *
 * No vscode dependency — usable from workers/tests.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { execFile } from 'child_process';
import {
    STANDALONE_TOKEN_PATH,
    STANDALONE_TOKEN_BACKUP_PATH,
    STANDALONE_TOKEN_ROLLBACK_PATH,
    HUB_DAEMON_DIR,
} from '../shared/agPaths';
import { createLogger } from '../utils/logger';
import { AICODE_SCOPE } from '../constants';
import { GoogleAuthService } from './googleAuth';
import { readKeyringRaw, writeKeyringRaw } from './keyringStore';

const log = createLogger('StandaloneAuth');

/** Poll interval while waiting for the respawned hub to publish itself. */
const HUB_POLL_INTERVAL_MS = 500;
/** Default budget for a hub respawn (IDE respawns it within ~1-2s in practice). */
export const HUB_RESTART_TIMEOUT_MS = 30_000;

// ─── Types ───────────────────────────────────────────────────────────

export interface StandaloneToken {
    accessToken: string;
    refreshToken: string;
    expiry: string;
    email?: string;
}

export interface HubInfo {
    pid: number;
    httpPort: number;
    httpsPort: number;
    csrfToken: string;
    lsVersion?: string;
    file: string;
    mtimeMs: number;
}

export interface ApplyResult {
    /** Token file written successfully (hub will read it on next start). */
    wrote: boolean;
    /** A hub was found and restarted. */
    restarted: boolean;
    /** True when no hub process existed (CLI-only / IDE closed) — file write is enough. */
    hubAbsent: boolean;
    /** Newly published hub, if one came back. */
    hub?: HubInfo;
    /** Email reported by the hub after restart, when it could be read. */
    email?: string;
    /**
     * The account's token is missing the `auth/aicode` scope the 2.x hub
     * requires. Nothing was written: the hub would have wiped the credential
     * file (signing the IDE out). The user must re-run "Add account" for this
     * account so the consent screen grants aicode.
     */
    scopeMissing?: boolean;
    error?: string;
}

// ─── Token file ──────────────────────────────────────────────────────

/** Read the current standalone token file (null when missing/unparseable). */
export function readStandaloneToken(): StandaloneToken | null {
    try {
        const raw = fs.readFileSync(STANDALONE_TOKEN_PATH, 'utf8');
        return parseStandaloneTokenDocument(raw);
    } catch {
        return null;
    }
}

/** Read the current active standalone credential (OS keyring first, file fallback). */
export async function readActiveStandaloneToken(): Promise<StandaloneToken | null> {
    try {
        const keyringRaw = await readKeyringRaw();
        if (keyringRaw) {
            const parsed = parseStandaloneTokenDocument(keyringRaw);
            if (parsed) return parsed;
        }
    } catch {
        // Fall through to disk file
    }
    return readStandaloneToken();
}

/**
 * Parse the credential document in EITHER shape:
 *
 *   pre-2.0 (what this extension used to write) — flat:
 *     { "access_token": "...", "refresh_token": "...", "expiry": "..." }
 *
 *   2.x (what the hub writes itself) — nested under `token`:
 *     { "token": { "access_token": "...", "token_type": "Bearer", ... },
 *       "auth_method": "consumer", "id_token_email": "...",
 *       "aicode_scope_sign_out_attempted_at": 0 }
 *
 * Exported for tests / diagnostics; never logs the values.
 */
export function parseStandaloneTokenDocument(raw: string): StandaloneToken | null {
    let parsed: any;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    const inner = (parsed.token && typeof parsed.token === 'object') ? parsed.token : parsed;
    const accessToken = String(
        inner.access_token ?? inner.accessToken ?? parsed.access_token ?? parsed.accessToken ?? '',
    );
    const refreshToken = String(
        inner.refresh_token ?? inner.refreshToken ?? parsed.refresh_token ?? parsed.refreshToken ?? '',
    );
    const expiry = String(inner.expiry ?? inner.expiryDate ?? parsed.expiry ?? parsed.expiryDate ?? '');
    const email = String(parsed.id_token_email ?? parsed.email ?? '').trim() || undefined;
    if (!accessToken) return null;
    return { accessToken, refreshToken, expiry, email };
}

/** RFC3339 UTC without milliseconds — the format the hub writes itself. */
function toHubExpiry(expiry: number): string {
    // Accepts epoch seconds (this extension's convention: USS expiryDateSeconds)
    // and epoch milliseconds (values > 1e11 are clearly ms).
    let ms: number;
    if (!Number.isFinite(expiry) || expiry <= 0) {
        ms = Date.now() + 3600_000;
    } else if (expiry > 1e11) {
        ms = expiry;
    } else {
        ms = expiry * 1000;
    }
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function toTtlSeconds(expiry: number): number {
    if (!Number.isFinite(expiry) || expiry <= 0) return 3600;
    const expirySecs = expiry > 1e11 ? Math.floor(expiry / 1000) : Math.floor(expiry);
    return Math.max(60, expirySecs - Math.floor(Date.now() / 1000));
}

/**
 * Write the credential file consumed by the hub at startup (fallback / pre-1.5.20).
 *
 * @param expiryEpochSeconds expiry of accessToken in epoch SECONDS (same unit as
 *   USS `expiryDateSeconds`). Epoch ms is tolerated for safety.
 */
export function writeStandaloneToken(input: {
    accessToken: string;
    refreshToken: string;
    expiryEpochSeconds: number;
    email?: string;
}): boolean {
    const { accessToken, refreshToken } = input;
    if (!accessToken) {
        log.warn('writeStandaloneToken: empty access_token — refusing to write');
        return false;
    }
    if (!refreshToken) {
        // Hub treats a token file without refresh_token as "not authenticated".
        log.warn('writeStandaloneToken: empty refresh_token — hub will report unauthenticated');
    }

    // ── 2.x schema ───────────────────────────────────────────────────
    const expiryRfc = toHubExpiry(input.expiryEpochSeconds);
    const expiresIn = toTtlSeconds(input.expiryEpochSeconds);
    const payload = {
        token: {
            access_token: accessToken,
            token_type: 'Bearer',
            refresh_token: refreshToken ?? '',
            expiry: expiryRfc,
            expires_in: expiresIn,
        },
        auth_method: 'consumer',
        ...(input.email ? { id_token_email: input.email } : {}),
        // Non-zero means "a scope sign-out was already attempted"; the hub's
        // heal/refresh path skips refresh while this is set (MarkAICodeScopeSignOutAttempted).
        aicode_scope_sign_out_attempted_at: 0,
        // ── legacy flat mirror (pre-2.0 readers) ──
        access_token: accessToken,
        refresh_token: refreshToken ?? '',
        expiry: expiryRfc,
    };

    try {
        fs.mkdirSync(path.dirname(STANDALONE_TOKEN_PATH), { recursive: true });
        if (fs.existsSync(STANDALONE_TOKEN_PATH)) {
            try {
                fs.copyFileSync(STANDALONE_TOKEN_PATH, STANDALONE_TOKEN_ROLLBACK_PATH);
                fs.copyFileSync(STANDALONE_TOKEN_PATH, STANDALONE_TOKEN_BACKUP_PATH);
            } catch (e: any) {
                log.warn('backup of previous standalone token failed:', e?.message);
            }
        }
        const body = JSON.stringify(payload, null, 2);
        const tmp = `${STANDALONE_TOKEN_PATH}.tmp`;
        fs.writeFileSync(tmp, body, { mode: 0o600 });
        fs.renameSync(tmp, STANDALONE_TOKEN_PATH);
        fs.writeFileSync(STANDALONE_TOKEN_BACKUP_PATH, body, { mode: 0o600 });
        log.info(`standalone token written (nested 2.x shape, expiry=${expiryRfc}, refresh_token=${refreshToken ? 'present' : 'MISSING'})`);
        return true;
    } catch (e: any) {
        log.error('writeStandaloneToken failed:', e?.message);
        return false;
    }
}

/**
 * Write standalone credentials to BOTH OS Keyring (`gemini:antigravity`, primary
 * in agy >= 1.5.x) and the fallback disk file (`~/.gemini/jetski-standalone-oauth-token`).
 *
 * Keyring uses a compact payload without legacy flat mirror keys to stay well
 * below Windows CredWrite's 2560-byte CRED_MAX_CREDENTIAL_BLOB_SIZE limit.
 */
export async function writeStandaloneCredentials(input: {
    accessToken: string;
    refreshToken: string;
    expiryEpochSeconds: number;
    email?: string;
}): Promise<{ keyringWrote: boolean; fileWrote: boolean }> {
    const { accessToken, refreshToken } = input;
    if (!accessToken) {
        log.warn('writeStandaloneCredentials: empty access_token — refusing to write');
        return { keyringWrote: false, fileWrote: false };
    }

    const expiryRfc = toHubExpiry(input.expiryEpochSeconds);
    const expiresIn = toTtlSeconds(input.expiryEpochSeconds);
    const compactPayload = JSON.stringify({
        token: {
            access_token: accessToken,
            token_type: 'Bearer',
            refresh_token: refreshToken ?? '',
            expiry: expiryRfc,
            expires_in: expiresIn,
        },
        auth_method: 'consumer',
        ...(input.email ? { id_token_email: input.email } : {}),
        aicode_scope_sign_out_attempted_at: 0,
    });

    const keyringWrote = await writeKeyringRaw(compactPayload);
    const fileWrote = writeStandaloneToken(input);
    log.info(`credentials synced (keyring=${keyringWrote}, file=${fileWrote}, expiry=${expiryRfc})`);
    return { keyringWrote, fileWrote };
}

// ─── Hub discovery ───────────────────────────────────────────────────

function isPidAlive(pid: number): boolean {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (e: any) {
        // EPERM = process exists but owned by someone else.
        return e?.code === 'EPERM';
    }
}

/** Parse every daemon/hub_*.json, newest first. */
function listHubInfos(): HubInfo[] {
    let names: string[] = [];
    try {
        names = fs.readdirSync(HUB_DAEMON_DIR);
    } catch {
        return [];
    }

    const out: HubInfo[] = [];
    for (const name of names) {
        if (!/^hub_.*\.json$/.test(name)) continue;
        const file = path.join(HUB_DAEMON_DIR, name);
        try {
            const stat = fs.statSync(file);
            const data = JSON.parse(fs.readFileSync(file, 'utf8'));
            const pid = Number(data.pid);
            if (!Number.isFinite(pid) || pid <= 0) continue;
            out.push({
                pid,
                httpPort: Number(data.httpPort) || 0,
                httpsPort: Number(data.httpsPort) || 0,
                csrfToken: String(data.csrfToken ?? ''),
                lsVersion: data.lsVersion ? String(data.lsVersion) : undefined,
                file,
                mtimeMs: stat.mtimeMs,
            });
        } catch {
            // Unreadable/partial file — ignore (hub may be mid-write).
        }
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** All live hubs from daemon/hub_*.json, newest first and deduped by PID. */
export function listLiveHubs(): HubInfo[] {
    const seen = new Set<number>();
    const out: HubInfo[] = [];
    for (const hub of listHubInfos()) {
        if (seen.has(hub.pid) || !isPidAlive(hub.pid)) continue;
        seen.add(hub.pid);
        out.push(hub);
    }
    return out;
}

/** The hub that is currently running, or null. */
export function findLiveHub(): HubInfo | null {
    return listLiveHubs()[0] ?? null;
}

/** Live hub PIDs (from daemon files) — deduped. */
export function listLiveHubPids(): number[] {
    return listLiveHubs().map(h => h.pid);
}

// ─── Hub RPC (plain http, no cert juggling) ──────────────────────────

const LS_SERVICE_PATH = '/exa.language_server_pb.LanguageServerService';

function postJson(hub: HubInfo, rpc: string, body: unknown = {}, timeoutMs = 4000): Promise<any> {
    return new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request(
            {
                host: '127.0.0.1',
                port: hub.httpPort,
                path: `${LS_SERVICE_PATH}/${rpc}`,
                method: 'POST',
                timeout: timeoutMs,
                headers: {
                    'Content-Type': 'application/json',
                    'Connect-Protocol-Version': '1',
                    'Content-Length': Buffer.byteLength(payload),
                    'x-codeium-csrf-token': hub.csrfToken,
                },
            },
            (res) => {
                let buf = '';
                res.setEncoding('utf8');
                res.on('data', (c) => { buf += c; });
                res.on('end', () => {
                    try {
                        resolve(JSON.parse(buf));
                    } catch {
                        reject(new Error(`non-JSON response (${res.statusCode}): ${buf.slice(0, 160)}`));
                    }
                });
            },
        );
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        req.end(payload);
    });
}

/** Pull the first e-mail address out of a hub RPC response (shape-agnostic). */
function extractEmail(value: unknown): string | undefined {
    const raw = JSON.stringify(value ?? {});
    const m = raw.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    return m ? m[0] : undefined;
}

/** Check whether the given hub currently has a valid signed-in session. */
export async function isHubAuthenticated(hub: HubInfo): Promise<boolean> {
    try {
        const res = await postJson(hub, 'GetAuthStatus');
        if (typeof res?.authResult?.hasValidAuth === 'boolean') {
            return res.authResult.hasValidAuth;
        }
        return Boolean(await probeHubEmail(hub));
    } catch {
        return false;
    }
}

/** Ask the hub which account it is currently serving. */
export async function probeHubEmail(hub: HubInfo): Promise<string | undefined> {
    try {
        const status = await postJson(hub, 'GetUserStatus');
        const email = extractEmail(status);
        if (email) return email;
        const auth = await postJson(hub, 'GetAuthStatus');
        return extractEmail(auth);
    } catch (e: any) {
        log.warn(`probeHubEmail failed on port ${hub.httpPort}:`, e?.message);
        return undefined;
    }
}

// ─── Hub restart ─────────────────────────────────────────────────────

function killPid(pid: number): Promise<void> {
    return new Promise((resolve) => {
        try {
            // On Windows this maps to TerminateProcess; on POSIX SIGTERM is enough
            // for the hub, and the IDE respawns it either way.
            process.kill(pid, 'SIGTERM');
        } catch (e: any) {
            if (e?.code === 'ESRCH') return resolve();
            // Fallback: taskkill can terminate processes Node isn't allowed to signal.
            execFile('taskkill', ['/PID', String(pid), '/F'], () => resolve());
            return;
        }
        resolve();
    });
}

/**
 * Restart every live hub so it re-reads the standalone token file.
 *
 * The IDE owns the hub lifecycle: it respawns the process within ~1-2s and
 * writes a fresh daemon/hub_<httpPort>.json (new port + new CSRF). We wait for
 * that file instead of guessing ports.
 */
export async function restartHubs(
    opts: { timeoutMs?: number; expectedEmail?: string } = {},
): Promise<{ restarted: boolean; hub?: HubInfo; email?: string; error?: string }> {
    const timeoutMs = opts.timeoutMs ?? HUB_RESTART_TIMEOUT_MS;
    const before = listHubInfos();
    const oldPids = new Set<number>(listLiveHubPids());
    const startedAt = Date.now();

    if (oldPids.size === 0) {
        log.info('no live hub found — nothing to restart (token file is enough for next start)');
        return { restarted: false };
    }

    log.info(`restarting ${oldPids.size} hub process(es): ${[...oldPids].join(', ')}`);
    await Promise.all([...oldPids].map(killPid));

    // Wait for a *different* live hub to appear (IDE respawns it).
    const deadline = startedAt + timeoutMs;
    while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, HUB_POLL_INTERVAL_MS));
        const candidate = listHubInfos().find(
            (h) => !oldPids.has(h.pid) && h.mtimeMs >= startedAt - 2_000 && isPidAlive(h.pid),
        );
        if (candidate) {
            log.info(`hub respawned: pid=${candidate.pid} http=${candidate.httpPort} https=${candidate.httpsPort} v=${candidate.lsVersion ?? '?'}`);
            let email: string | undefined;
            // Give the hub a moment to finish auth bootstrap, then read identity.
            for (let attempt = 0; attempt < 10 && !email; attempt++) {
                email = await probeHubEmail(candidate);
                if (!email) await new Promise((r) => setTimeout(r, 500));
            }
            if (email) {
                log.info(`hub identity after restart: ${email}`);
                if (opts.expectedEmail && email.toLowerCase() !== opts.expectedEmail.toLowerCase()) {
                    log.warn(`hub identity mismatch: expected ${opts.expectedEmail}, hub reports ${email}`);
                }
            } else {
                log.warn('hub restarted but identity could not be read (RPC)');
            }
            return { restarted: true, hub: candidate, email };
        }
    }

    const stillOld = before.filter((h) => oldPids.has(h.pid) && isPidAlive(h.pid));
    const error = stillOld.length
        ? `hub survived kill (pid ${stillOld.map((h) => h.pid).join(', ')})`
        : 'hub did not respawn within timeout — reopen the IDE window to reload the account';
    log.warn(error);
    return { restarted: false, error };
}

// ─── Public entry point ──────────────────────────────────────────────

/**
 * Make the running Antigravity hub serve the given account.
 *
 * 1. Write ~/.gemini/jetski-standalone-oauth-token
 * 2. Restart the hub (if any) so it re-reads the file
 * 3. Read back the identity the hub now serves
 *
 * Never throws — a failed hub sync must not abort the USS-side switch.
 */
export async function applyAccountToHub(
    account: { accessToken: string; refreshToken: string; expiryEpochSeconds: number; email?: string },
    opts: { restartTimeoutMs?: number; skipRestart?: boolean; skipScopeCheck?: boolean } = {},
): Promise<ApplyResult> {
    // Preflight: the 2.x hub only keeps a token that carries the aicode scope.
    // Anything else is dropped AND the credential file is rewritten to the
    // signed-out stub, which logs the IDE out. Refusing to write is the safe
    // failure mode: the previous account stays active and the user is told to
    // re-auth this one.
    if (!opts.skipScopeCheck) {
        const scopeState = await new GoogleAuthService().hasAicodeScope(account.accessToken);
        if (scopeState === false) {
            log.warn(`refusing to write token for ${account.email ?? '?'}: missing scope ${AICODE_SCOPE} (re-auth required)`);
            return {
                wrote: false,
                restarted: false,
                hubAbsent: false,
                scopeMissing: true,
                error: 'account token lacks the aicode scope — remove and re-add this account to grant it',
            };
        }
    }

    const { keyringWrote, fileWrote } = await writeStandaloneCredentials({
        accessToken: account.accessToken,
        refreshToken: account.refreshToken,
        expiryEpochSeconds: account.expiryEpochSeconds,
        email: account.email,
    });
    if (!keyringWrote && !fileWrote) {
        return { wrote: false, restarted: false, hubAbsent: false, error: 'keyring and token file writes both failed' };
    }
    if (!keyringWrote) {
        log.warn('applyAccountToHub: keyring write failed — hub may stay on previous account if OS keyring is prioritized');
    }

    if (opts.skipRestart) {
        return { wrote: true, restarted: false, hubAbsent: false };
    }

    const hadHub = listLiveHubPids().length > 0;
    try {
        const r = await restartHubs({ timeoutMs: opts.restartTimeoutMs, expectedEmail: account.email });
        return {
            wrote: true,
            restarted: r.restarted,
            hubAbsent: !hadHub,
            hub: r.hub,
            email: r.email,
            error: r.error,
        };
    } catch (e: any) {
        log.error('applyAccountToHub failed:', e?.message);
        return { wrote: true, restarted: false, hubAbsent: !hadHub, error: e?.message };
    }
}
