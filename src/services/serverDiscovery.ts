import * as path from 'path';
import { ServerInfo, QuotaSummaryGroup } from '../types';
import { isWindows, CASCADE_PROBE_TIMEOUT_MS } from '../constants';
import { callLsJson, findCandidates, getListeningPortsMap, getHubWorkspaceMap } from '../utils/lsClient';
import { parseQuotaSummary } from '../utils/lsTypes';
import { listLiveHubs, HubInfo } from './standaloneAuth';
import { createLogger } from '../utils/logger';

const log = createLogger('ServerDiscovery');

function normalizeFsPath(p: string): string {
    const resolved = path.resolve(p).replace(/[\\/]+$/, '');
    return isWindows ? resolved.toLowerCase() : resolved;
}

export class ServerDiscoveryService {

    /**
     * Discover the local Antigravity language server / hub.
     *
     * Strategy:
     * 1. Antigravity 2.x hub daemon files (`~/.gemini/antigravity/daemon/hub_*.json`)
     *    matched to the current workspace via `--add-dir` when multiple hubs run.
     *    (Required for agy >= 1.5.2 where `--csrf_token` moved to env.)
     * 2. Legacy pre-2.x process scan (`findCandidates`) + listening port probe.
     */
    async discover(workspaceId?: string, workspaceFsPath?: string): Promise<ServerInfo | null> {
        try {
            // ── Primary: 2.x hub daemon files ─────────────────────────
            const hubs = listLiveHubs();
            if (hubs.length > 0) {
                let orderedHubs: HubInfo[] = hubs;
                if (workspaceFsPath && hubs.length > 1) {
                    const wsMap = await getHubWorkspaceMap();
                    const targetNorm = normalizeFsPath(workspaceFsPath);
                    orderedHubs = [...hubs].sort((a, b) => {
                        const dirA = wsMap.get(a.pid);
                        const dirB = wsMap.get(b.pid);
                        const matchA = dirA ? normalizeFsPath(dirA) === targetNorm : false;
                        const matchB = dirB ? normalizeFsPath(dirB) === targetNorm : false;
                        return (matchA ? 0 : 1) - (matchB ? 0 : 1);
                    });
                }

                for (const hub of orderedHubs) {
                    if (hub.httpPort <= 0 || !hub.csrfToken) continue;
                    const info: ServerInfo = {
                        port: hub.httpPort,
                        httpsPort: hub.httpsPort > 0 ? hub.httpsPort : undefined,
                        csrfToken: hub.csrfToken,
                        protocol: 'http',
                    };
                    try {
                        await this.probe(info);
                        log.diag(`discover: ✓ hub port=${info.port} https=${info.httpsPort ?? 'none'} pid=${hub.pid}`);
                        return info;
                    } catch {
                        log.diag(`discover: hub port ${hub.httpPort} pid=${hub.pid} failed probe`);
                    }
                }
            }

            // ── Fallback: Legacy LS process scan ─────────────────────
            let candidates = await findCandidates();

            log.diag(`discover: ${candidates.length} legacy candidates on ${isWindows ? 'Windows' : 'Unix'} (wsFilter=${workspaceId ?? 'none'})`);
            if (candidates.length > 0) {
                log.diag(`discover: ${candidates.map(c => `pid=${c.pid} wsId=${c.wsId ?? 'global'}`).join(' | ')}`);
            }

            if (workspaceId) {
                const matching = candidates.filter(c => c.wsId === workspaceId);
                log.diag(`discover: workspace filter '${workspaceId}' → ${matching.length}/${candidates.length} match`);
                if (matching.length > 0) {
                    candidates = matching;
                }
            }

            const portMap = await getListeningPortsMap();

            for (const cand of candidates) {
                const ports = portMap.get(cand.pid) || (cand.httpsPort ? [cand.httpsPort] : []);
                log.diag(`discover: pid=${cand.pid} → ports: [${ports.join(', ')}]`);
                if (ports.length === 0) {
                    log.warn(`discover: pid=${cand.pid} has no listening TCP ports — skipping`);
                    continue;
                }

                for (const port of ports) {
                    try {
                        await this.probe({ port, csrfToken: cand.csrfToken, protocol: 'http' });
                        log.diag(`discover: ✓ port ${port} pid=${cand.pid}`);
                        return { port, csrfToken: cand.csrfToken, protocol: 'http' as const, httpsPort: cand.httpsPort };
                    } catch {
                        log.diag(`discover: port ${port} failed`);
                    }
                }
            }

        } catch (e: any) {
            log.warn('discover: exception during discovery:', e?.message);
        }

        return null;
    }

    /**
     * Discover the hub / LS instance that handles cascade/chat operations.
     */
    async discoverCascadeServer(cascadeId: string, workspaceServer?: ServerInfo | null): Promise<ServerInfo | null> {
        try {
            // ── Primary: 2.x hub daemon files ─────────────────────────
            const hubs = listLiveHubs();
            if (hubs.length > 0) {
                const orderedHubs = workspaceServer
                    ? [...hubs].sort((a, b) =>
                        (a.httpPort === workspaceServer.port ? 0 : 1) - (b.httpPort === workspaceServer.port ? 0 : 1),
                    )
                    : hubs;

                let firstReachableHub: ServerInfo | null = null;
                for (const hub of orderedHubs) {
                    if (hub.httpPort <= 0 || !hub.csrfToken) continue;
                    const info: ServerInfo = {
                        port: hub.httpPort,
                        httpsPort: hub.httpsPort > 0 ? hub.httpsPort : undefined,
                        csrfToken: hub.csrfToken,
                        protocol: 'http',
                    };
                    try {
                        const resp = await callLsJson(info, 'GetCascadeTrajectory', { cascade_id: cascadeId }, CASCADE_PROBE_TIMEOUT_MS);
                        const metaCount = parseInt(resp?.numTotalGeneratorMetadata || '0', 10);
                        if (!firstReachableHub) firstReachableHub = info;
                        if (metaCount > 0) return info;
                    } catch { /* hub doesn't have or respond for this cascade */ }
                }
                if (firstReachableHub) return firstReachableHub;
            }

            // ── Fallback: Legacy LS process scan ─────────────────────
            const candidates = await findCandidates();
            const globalCandidates = candidates.filter(c => !c.wsId);

            let firstReachableGlobal: ServerInfo | null = null;
            const portMap = await getListeningPortsMap();

            for (const cand of globalCandidates) {
                const ports = portMap.get(cand.pid) || (cand.httpsPort ? [cand.httpsPort] : []);
                if (ports.length === 0) continue;

                for (const port of ports) {
                    try {
                        const info: ServerInfo = { port, csrfToken: cand.csrfToken, protocol: 'http' as const, httpsPort: cand.httpsPort };
                        const resp = await callLsJson(info, 'GetCascadeTrajectory', { cascade_id: cascadeId }, CASCADE_PROBE_TIMEOUT_MS);
                        const metaCount = parseInt(resp?.numTotalGeneratorMetadata || '0', 10);
                        if (!firstReachableGlobal) firstReachableGlobal = info;
                        if (metaCount > 0) return info;
                    } catch { /* port doesn't respond */ }
                }
            }

            if (firstReachableGlobal) return firstReachableGlobal;
        } catch { /* expected: HTTP probe may fail if port not listening */ }

        return workspaceServer ?? null;
    }

    /** Fetch GetUserStatus from the local language server */
    fetchLocalQuota(serverInfo: ServerInfo): Promise<any> {
        return callLsJson(serverInfo, 'GetUserStatus', {
            metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' },
        }, CASCADE_PROBE_TIMEOUT_MS);
    }

    /** Fetch RetrieveUserQuotaSummary from the local language server (5h/weekly/tier buckets) */
    async fetchLocalQuotaSummary(serverInfo: ServerInfo): Promise<QuotaSummaryGroup[]> {
        try {
            const resp = await callLsJson(serverInfo, 'RetrieveUserQuotaSummary', {
                metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' },
            }, CASCADE_PROBE_TIMEOUT_MS);
            return parseQuotaSummary(resp);
        } catch {
            return [];
        }
    }

    /** Quick probe to validate a server candidate */
    private probe(serverInfo: ServerInfo): Promise<void> {
        return this.fetchLocalQuota(serverInfo).then(() => {});
    }
}
