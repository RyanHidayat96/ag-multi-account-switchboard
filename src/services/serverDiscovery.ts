import { ServerInfo } from '../types';
import { isWindows, CASCADE_PROBE_TIMEOUT_MS } from '../constants';
import { callLsJson, findCandidates, getListeningPortsMap } from '../utils/lsClient';
import { createLogger } from '../utils/logger';

const log = createLogger('ServerDiscovery');

export class ServerDiscoveryService {

    /**
     * Discover the local Antigravity language server.
     * 
     * Strategy:
     * 1. Process scan → find language_server PIDs + LSP CSRF tokens
     * 2. Port scan → find actual TCP listening ports for each PID
     * 3. Probe each port+CSRF combination until GetUserStatus responds
     * 
     * macOS/Linux: uses `ps` + `lsof`
     * Windows:     uses `wmic` + `netstat`
     */
    async discover(workspaceId?: string): Promise<ServerInfo | null> {
        try {
            let candidates = await findCandidates();

            log.diag(`discover: ${candidates.length} candidates on ${isWindows ? 'Windows' : 'Unix'} (wsFilter=${workspaceId ?? 'none'})`);
            if (candidates.length > 0) {
                log.diag(`discover: ${candidates.map(c => `pid=${c.pid} wsId=${c.wsId ?? 'global'}`).join(' | ')}`);
            }

            // STRICT workspace isolation: if workspaceId is provided,
            // ONLY try candidates from the same workspace.
            // Falling through to other workspaces causes wrong-LS contamination.
            if (workspaceId) {
                const matching = candidates.filter(c => c.wsId === workspaceId);
                log.diag(`discover: workspace filter '${workspaceId}' → ${matching.length}/${candidates.length} match`);
                if (matching.length > 0) {
                    candidates = matching; // Only probe our workspace's LS
                }
                // If no match found, fall through to all candidates (cold start)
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
                    } catch (e: any) {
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
     * Discover the LS instance that handles cascade/chat operations.
     *
     * The IDE runs TWO LS processes:
     *   1. Workspace LS (--workspace_id, --enable_lsp) → code completions, quota
     *   2. Global LS (no workspace_id) → cascade/chat inference, generator metadata
     *
     * Context window data (GetCascadeTrajectory, generator metadata) lives on the
     * GLOBAL LS. Standard discover() finds the workspace LS, which returns empty
     * trajectory data for cascades it doesn't manage.
     *
     * Strategy: try ALL LS instances, probe each with GetCascadeTrajectory for the
     * given cascadeId, and return the one that has actual data (numTotalGeneratorMetadata > 0).
     * Falls back to the workspace LS if no cascade-specific LS is found.
     */
    async discoverCascadeServer(cascadeId: string, workspaceServer?: ServerInfo | null): Promise<ServerInfo | null> {
        try {
            const candidates = await findCandidates();

            // Prioritize Global LS (no wsId) over Workspace LS (has wsId).
            // The Global LS holds live cascade/chat inference data;
            // Workspace LS only has a stale snapshot.
            const globalCandidates = candidates.filter(c => !c.wsId);

            // Track the first reachable Global LS — even if it has no data for this
            // cascade yet (brand new conversation), it's still the correct target
            // because inference runs on the Global LS.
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

            // Brand new cascade: Global LS is reachable but has no metadata yet.
            // Return it anyway — data will appear once inference starts.
            if (firstReachableGlobal) return firstReachableGlobal;
        } catch { /* expected: HTTP probe may fail if port not listening */
            // Discovery failed
        }

        // Fallback: return workspace server only if no Global LS is reachable
        return workspaceServer ?? null;
    }

    /** Fetch GetUserStatus from the local language server */
    fetchLocalQuota(serverInfo: ServerInfo): Promise<any> {
        return callLsJson(serverInfo, 'GetUserStatus', {
            metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' },
        }, CASCADE_PROBE_TIMEOUT_MS);
    }

    /** Quick probe to validate a server candidate */
    private probe(serverInfo: ServerInfo): Promise<void> {
        return this.fetchLocalQuota(serverInfo).then(() => {});
    }
}
