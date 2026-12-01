/**
 * Language Server HTTP client utilities — shared across all LS callers.
 *
 * Previously duplicated in accountSwitch.ts and tokenBase.ts.
 * Centralised here so each fix only needs to happen once.
 *
 * Process-discovery strategy:
 *   - macOS/Linux: `ps -A -ww -o args` + grep
 *   - Windows:     `wmic process … get CommandLine`
 *
 * Both approaches read --https_server_port and --csrf_token directly from
 * the process argv, which is faster than going via lsof/netstat (that is
 * serverDiscovery.ts's concern, which resolves the separate API port).
 */

import * as https from 'https';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import {
    LS_CERT_PATHS, LS_PROCESS_GREP, LS_PROCESS_REGEX, LS_SERVICE_PATH, CSRF_TOKEN_RE, isWindows,
    PROCESS_EXEC_TIMEOUT_MS, WMIC_EXEC_TIMEOUT_MS, LSOF_EXEC_TIMEOUT_MS,
    LS_REQUEST_TIMEOUT_MS, DEFAULT_LS_TIMEOUT_MS,
} from '../constants';
import { collectBuffer } from './http';
import { listLiveHubs } from '../services/standaloneAuth';

const execAsync = promisify(exec);

/**
 * Returns raw command-line strings for all processes matching `grep` on Windows.
 * Prefers PowerShell (works on Win 11 22H2+ where wmic is removed), falls back to wmic.
 * Never throws — returns [] on any failure.
 */
export async function getWindowsProcessLines(grep: string): Promise<string[]> {
    const ps = `powershell -NoProfile -Command "Get-WmiObject Win32_Process | Where-Object { $_.CommandLine -like '*${grep}*' } | Select-Object -ExpandProperty CommandLine"`;
    const wmic = `wmic process where "CommandLine like '%${grep}%'" get CommandLine /format:value 2>nul`;
    try {
        const { stdout } = await execAsync(ps, { timeout: PROCESS_EXEC_TIMEOUT_MS });
        return stdout.split('\n').map(l => l.trim()).filter(Boolean);
    } catch { /* expected: base64 decode may fail for non-protobuf data */
        try {
            const { stdout } = await execAsync(wmic, { timeout: WMIC_EXEC_TIMEOUT_MS });
            // wmic /format:value emits "CommandLine=<value>" lines
            return stdout.split('\n')
                .map(l => l.replace(/^CommandLine=/i, '').trim())
                .filter(Boolean);
        } catch { /* expected: CSRF extraction heuristic — try next pattern */
            return [];
        }
    }
}

/** { port, csrf, wsId } tuple extracted from a running Language Server process */
export interface LsEndpoint {
    port: number;
    csrf: string;
    /** workspace_id from LS process args — used to match the active workspace */
    wsId?: string;
    protocol?: 'http' | 'https';
    pid?: string;
}

export interface LsCandidate {
    pid: string;
    csrfToken: string;
    wsId?: string;
    httpsPort?: number;
}

/**
 * Map live `agy` hub PIDs to their `--add-dir` workspace folder path.
 * Used for multi-window hub selection in v1.5.2+ where `--csrf_token` is no
 * longer present on the command line (endpoint + CSRF live in hub_*.json).
 * Never throws — returns an empty Map on failure.
 */
export async function getHubWorkspaceMap(): Promise<Map<number, string>> {
    const map = new Map<number, string>();
    try {
        let lines: string[] = [];
        if (isWindows) {
            const ps = `powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'agy.exe' } | ForEach-Object { ($_.ProcessId.ToString() + '|||' + $_.CommandLine) }"`;
            const { stdout } = await execAsync(ps, { timeout: PROCESS_EXEC_TIMEOUT_MS });
            lines = stdout.split('\n').map(l => l.trim()).filter(Boolean);
        } else {
            const { stdout } = await execAsync(
                `ps -A -ww -o pid,args | grep -E "agy(\\.exe)?\\s+--hub|--hub-port=" | grep -v grep`,
                { timeout: LSOF_EXEC_TIMEOUT_MS },
            );
            lines = stdout.split('\n').map(l => {
                const m = l.trim().match(/^(\d+)\s+(.*)$/);
                return m ? `${m[1]}|||${m[2]}` : '';
            }).filter(Boolean);
        }

        for (const line of lines) {
            const sepIdx = line.indexOf('|||');
            if (sepIdx <= 0) continue;
            const pid = parseInt(line.substring(0, sepIdx).trim(), 10);
            if (!Number.isFinite(pid) || pid <= 0) continue;
            const cmdLine = line.substring(sepIdx + 3);
            const dirMatch = cmdLine.match(/--add-dir(?:=|\s+)(?:"([^"]+)"|(\S+))/);
            const dir = (dirMatch?.[1] || dirMatch?.[2] || '').trim();
            if (dir) map.set(pid, dir);
        }
    } catch { /* non-fatal: multi-window tie-breaking degrades to newest hub */ }
    return map;
}

/**
 * Discover running Language Server candidate processes.
 * Cross-platform: PowerShell (+ wmic fallback) on Windows, ps on Unix.
 */
export async function findCandidates(): Promise<LsCandidate[]> {
    if (isWindows) {
        const ps = `powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match '${LS_PROCESS_REGEX.source}' } | ForEach-Object { ($_.ProcessId.ToString() + '|||' + $_.CommandLine) }"`;
        const wmic = `wmic process where "CommandLine like '%${LS_PROCESS_GREP}%'" get ProcessId,CommandLine /format:csv 2>nul`;
        let rawLines: string[] = [];
        try {
            const { stdout } = await execAsync(ps, { timeout: PROCESS_EXEC_TIMEOUT_MS });
            rawLines = stdout.split('\n').map(l => l.trim()).filter(Boolean);
        } catch {
            try {
                const { stdout } = await execAsync(wmic, { timeout: WMIC_EXEC_TIMEOUT_MS });
                const csvLines = stdout.split('\n').map(l => l.trim()).filter(Boolean);
                for (const line of csvLines.slice(1)) {
                    const cols = line.split(',');
                    if (cols.length >= 3) {
                        const pid = cols[cols.length - 1].trim();
                        const cmdLine = cols.slice(1, -1).join(',').trim();
                        rawLines.push(`${pid}|||${cmdLine}`);
                    }
                }
            } catch {
                return [];
            }
        }
        return rawLines.flatMap(line => {
            const sepIdx = line.indexOf('|||');
            let pid = '0';
            let cmdLine = line;
            if (sepIdx > 0) {
                const maybePid = line.substring(0, sepIdx).trim();
                if (/^\d+$/.test(maybePid)) {
                    pid = maybePid;
                    cmdLine = line.substring(sepIdx + 3);
                }
            }
            const csrf = cmdLine.match(CSRF_TOKEN_RE)?.[1];
            if (!csrf) return [];
            const wsId = cmdLine.match(/--workspace_id[\s=]+(\S+)/)?.[1];
            const httpsPortMatch = cmdLine.match(/--https_server_port[\s=]+(\d+)/);
            return [{
                pid,
                csrfToken: csrf,
                wsId,
                httpsPort: httpsPortMatch ? parseInt(httpsPortMatch[1], 10) : undefined,
            }];
        });
    } else {
        try {
            const { stdout } = await execAsync(
                `ps -A -ww -o pid,args | grep "${LS_PROCESS_GREP}" | grep -v grep`,
                { timeout: LSOF_EXEC_TIMEOUT_MS },
            );
            const candidates: LsCandidate[] = [];
            for (const line of stdout.split('\n')) {
                if (!line.trim()) continue;
                const pidMatch = line.trim().match(/^(\d+)\s/);
                if (!pidMatch) continue;
                const tokenMatch = line.match(CSRF_TOKEN_RE);
                if (!tokenMatch) continue;
                const wsMatch = line.match(/--workspace_id\s+(\S+)/);
                const httpsPortMatch = line.match(/--https_server_port\s+(\d+)/);
                candidates.push({
                    pid: pidMatch[1],
                    csrfToken: tokenMatch[1],
                    wsId: wsMatch?.[1],
                    httpsPort: httpsPortMatch ? parseInt(httpsPortMatch[1], 10) : undefined,
                });
            }
            return candidates;
        } catch {
            return [];
        }
    }
}

/**
 * Get map of PID -> listening TCP ports across all running processes.
 * Executes netstat/lsof only once for maximum performance (~30ms).
 */
export async function getListeningPortsMap(): Promise<Map<string, number[]>> {
    const map = new Map<string, number[]>();
    try {
        if (isWindows) {
            const { stdout } = await execAsync(`netstat -ano -p TCP 2>nul`, { timeout: PROCESS_EXEC_TIMEOUT_MS });
            for (const line of stdout.split('\n')) {
                if (!line.includes('LISTENING')) continue;
                const parts = line.trim().split(/\s+/);
                const pid = parts[parts.length - 1];
                const portMatch = parts[1]?.match(/:(\d+)$/);
                if (pid && portMatch) {
                    const port = parseInt(portMatch[1], 10);
                    if (!map.has(pid)) map.set(pid, []);
                    map.get(pid)!.push(port);
                }
            }
        } else {
            const { stdout } = await execAsync(`lsof -Pan -i TCP -sTCP:LISTEN 2>/dev/null`, { timeout: LSOF_EXEC_TIMEOUT_MS });
            for (const line of stdout.split('\n')) {
                const parts = line.trim().split(/\s+/);
                if (parts.length >= 9) {
                    const pid = parts[1];
                    const name = parts[parts.length - 2] || parts[parts.length - 1];
                    const portMatch = name.match(/:(\d+)$/);
                    if (pid && portMatch) {
                        const port = parseInt(portMatch[1], 10);
                        if (!map.has(pid)) map.set(pid, []);
                        map.get(pid)!.push(port);
                    }
                }
            }
        }
    } catch {}
    return map;
}

/**
 * Fast probe to test whether a listening port speaks HTTPS or HTTP ConnectRPC.
 */
export async function probePortProtocol(port: number, csrfToken: string): Promise<'https' | 'http' | null> {
    const isHttps = await new Promise<boolean>((resolve) => {
        const req = https.request({
            hostname: '127.0.0.1',
            port,
            path: `${LS_SERVICE_PATH}/GetUserStatus`,
            method: 'POST',
            rejectUnauthorized: false,
            headers: {
                'Content-Type': 'application/proto',
                'Connect-Protocol-Version': '1',
                'x-codeium-csrf-token': csrfToken,
                'Content-Length': '0',
            },
            timeout: 800,
        }, res => resolve(res.statusCode === 200));
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.end();
    });
    if (isHttps) return 'https';

    const isHttp = await new Promise<boolean>((resolve) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: `${LS_SERVICE_PATH}/GetUserStatus`,
            method: 'POST',
            headers: {
                'Content-Type': 'application/proto',
                'Connect-Protocol-Version': '1',
                'x-codeium-csrf-token': csrfToken,
                'Content-Length': '0',
            },
            timeout: 800,
        }, res => resolve(res.statusCode === 200));
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.end();
    });
    if (isHttp) return 'http';

    return null;
}

// ==================== Process Discovery ====================

/**
 * Find active Language Server processes and extract their HTTPS port + CSRF token.
 * Checks CLI args for --https_server_port, and dynamically resolves/probes
 * listening ports when CLI args omit the port (standard on Antigravity IDE Windows).
 */
export async function findLSEndpoints(): Promise<LsEndpoint[]> {
    try {
        const endpoints: LsEndpoint[] = [];

        // ── Post-2.x auth/RPC owner: `agy --hub` ──────────────────────────
        // Each hub publishes its own endpoint in
        // ~/.gemini/antigravity/daemon/hub_<httpPort>.json (pid + csrf), so no
        // process scan or port probing is needed (and CLI >= 1.5.2 omits --csrf_token
        // from argv). It is authoritative for auth calls, hence first.
        const hubs = listLiveHubs();
        const hubPids = new Set<string>();
        for (const hub of hubs) {
            hubPids.add(String(hub.pid));
            if (hub.httpPort > 0) {
                endpoints.push({
                    port: hub.httpPort,
                    csrf: hub.csrfToken,
                    protocol: 'http',
                    pid: String(hub.pid),
                });
            }
        }

        const candidates = await findCandidates();
        if (candidates.length === 0) return endpoints;

        const portMap = await getListeningPortsMap();

        for (const cand of candidates) {
            // Already covered by the daemon-file entry above.
            if (hubPids.has(cand.pid)) continue;

            if (cand.httpsPort) {
                endpoints.push({
                    port: cand.httpsPort,
                    csrf: cand.csrfToken,
                    wsId: cand.wsId,
                    protocol: 'https',
                    pid: cand.pid,
                });
                continue;
            }

            const candidatePorts = portMap.get(cand.pid) || [];
            let foundHttps: LsEndpoint | null = null;
            let foundHttp: LsEndpoint | null = null;

            for (const port of candidatePorts) {
                const proto = await probePortProtocol(port, cand.csrfToken);
                if (proto === 'https') {
                    foundHttps = {
                        port,
                        csrf: cand.csrfToken,
                        wsId: cand.wsId,
                        protocol: 'https',
                        pid: cand.pid,
                    };
                    break; // Prioritize HTTPS
                } else if (proto === 'http' && !foundHttp) {
                    foundHttp = {
                        port,
                        csrf: cand.csrfToken,
                        wsId: cand.wsId,
                        protocol: 'http',
                        pid: cand.pid,
                    };
                }
            }

            if (foundHttps) {
                endpoints.push(foundHttps);
            } else if (foundHttp) {
                endpoints.push(foundHttp);
            }
        }

        // Same port can be reached twice (argv https_port vs netstat) — keep first.
        const seenPorts = new Set<number>();
        return endpoints.filter((e) => {
            if (seenPorts.has(e.port)) return false;
            seenPorts.add(e.port);
            return true;
        });
    } catch {
        return [];
    }
}

// ==================== Certificate ====================

/**
 * Load the Language Server's self-signed TLS certificate.
 * Tries a dynamic path relative to the LS binary first, then falls back to
 * platform-specific installation paths defined in LS_CERT_PATHS.
 *
 * Returns undefined (never throws) — callers should fall back to
 * `rejectUnauthorized: false` when no cert is found.
 */
export function loadLSCert(): Buffer | undefined {
    const dynamicPath = path.join(
        path.dirname(require.main?.filename || ''),
        '..',
        'languageServer',
        'cert.pem',
    );
    for (const p of [dynamicPath, ...LS_CERT_PATHS]) {
        try { return fs.readFileSync(p); } catch { /* try next candidate */ }
    }
    return undefined;
}

// ==================== HTTP ====================

/**
 * Make a ConnectRPC-style POST to a Language Server endpoint.
 * Supports both HTTPS and HTTP endpoints.
 *
 * @param ls       - Endpoint info (port + CSRF token + optional protocol)
 * @param endpoint - Full gRPC path, e.g.
 *                   '/exa.language_server_pb.LanguageServerService/RegisterGdmUser'
 * @param ca       - Optional CA cert. If omitted TLS verification is skipped.
 */
export function callLSEndpoint(
    ls: LsEndpoint,
    endpoint: string,
    ca?: Buffer,
): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const isHttp = ls.protocol === 'http';
        const client = isHttp ? http : https;
        const req = client.request(
            {
                hostname: '127.0.0.1',
                port: ls.port,
                path: endpoint,
                method: 'POST',
                headers: {
                    'Content-Type': 'application/proto',
                    'Connect-Protocol-Version': '1',
                    'x-codeium-csrf-token': ls.csrf,
                    'Content-Length': '0',
                },
                ...(isHttp ? {} : (ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: false })),
            },
            async (res) => {
                try {
                    const { status, body } = await collectBuffer(res);
                    if (status === 200) {
                        resolve(body);
                    } else {
                        reject(new Error(`HTTP ${status}: ${body.toString().substring(0, 200)}`));
                    }
                } catch (e) { reject(e); }
            },
        );
        req.on('error', reject);
        req.setTimeout(LS_REQUEST_TIMEOUT_MS, () => req.destroy(new Error('LS request timed out')));
        req.end();
    });
}

// ==================== Unified LS HTTP Client ====================
//
// Single source of truth for all Language Server HTTP calls.
// Replaces 5 duplicate implementations in:
//   contextWindow.callLs, usage/index.callLsJson, serverDiscovery.fetchLocalQuota,
//   tokenBase.callHttp, rpcDirectClient.httpsPost

import { ServerInfo } from '../types';

/**
 * POST JSON to a Language Server HTTP endpoint and return parsed JSON.
 * This is the SSOT for all JSON-based LS communication.
 *
 * @param serverInfo  - Server connection info (port + csrf)
 * @param method      - RPC method name, e.g. 'GetAllCascadeTrajectories'
 * @param body        - JSON body to send (default: {})
 * @param timeoutMs   - Request timeout (default: 8000ms)
 */
export function callLsJson(
    serverInfo: ServerInfo,
    method: string,
    body: Record<string, unknown> = {},
    timeoutMs = DEFAULT_LS_TIMEOUT_MS,
): Promise<any> {
    const fullPath = method.startsWith('/') ? method : `${LS_SERVICE_PATH}/${method}`;

    return new Promise((resolve, reject) => {
        const bodyStr = JSON.stringify(body);
        const req = http.request({
            hostname: '127.0.0.1',
            port: serverInfo.port,
            path: fullPath,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(bodyStr),
                'Connect-Protocol-Version': '1',
                'X-Codeium-Csrf-Token': serverInfo.csrfToken,
            },
            timeout: timeoutMs,
        }, (res) => {
            let data = '';
            res.on('data', (chunk: string | Buffer) => { data += chunk; });
            res.on('end', () => {
                const status = res.statusCode ?? 0;
                if (status >= 200 && status < 300) {
                    try { resolve(JSON.parse(data)); }
                    catch { resolve(null); }
                } else {
                    reject(new Error(`${method} HTTP ${status}: ${data.substring(0, 200)}`));
                }
            });
            res.on('error', reject);
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error(`${method} timeout`)); });
        req.write(bodyStr);
        req.end();
    });
}

/**
 * POST to a Language Server HTTP endpoint and return raw Buffer (for proto responses).
 * This is the SSOT for all proto-binary LS communication.
 */
export function callLsProto(
    serverInfo: ServerInfo,
    endpointPath: string,
    timeoutMs = DEFAULT_LS_TIMEOUT_MS,
): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port: serverInfo.port,
            path: endpointPath,
            method: 'POST',
            headers: {
                'Content-Type': 'application/proto',
                'Content-Length': '0',
                'Connect-Protocol-Version': '1',
                'X-Codeium-Csrf-Token': serverInfo.csrfToken,
            },
            timeout: timeoutMs,
        }, async (res) => {
            try {
                const { status, body } = await collectBuffer(res);
                if (status === 200) {
                    resolve(body);
                } else {
                    reject(new Error(`HTTP ${status}: ${body.toString().substring(0, 100)}`));
                }
            } catch (e) { reject(e); }
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.end();
    });
}

/**
 * POST JSON to a Language Server HTTPS endpoint (for RPC Direct calls).
 * This is the SSOT for all HTTPS JSON-based LS communication.
 */
export function callLsHttpsJson(
    httpsPort: number,
    csrfToken: string,
    path: string,
    body: Record<string, unknown> = {},
    timeoutMs = DEFAULT_LS_TIMEOUT_MS,
): Promise<any> {
    return new Promise((resolve, reject) => {
        const bodyStr = JSON.stringify(body);
        const req = https.request({
            hostname: '127.0.0.1',
            port: httpsPort,
            path,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(bodyStr),
                'Connect-Protocol-Version': '1',
                'X-Codeium-Csrf-Token': csrfToken,
            },
            timeout: timeoutMs,
            rejectUnauthorized: false,
        }, (res) => {
            let data = '';
            res.on('data', (c: string | Buffer) => { data += c; });
            res.on('end', () => {
                if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                    try { resolve(JSON.parse(data)); }
                    catch { reject(new Error(`Invalid JSON from ${path}`)); }
                } else {
                    reject(new Error(`${path} returned ${res.statusCode}`));
                }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error(`${path} timeout`)); });
        req.write(bodyStr);
        req.end();
    });
}

