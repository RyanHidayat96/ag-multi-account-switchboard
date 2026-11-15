/**
 * AG Platform Paths — SSOT for Antigravity filesystem locations.
 * ═══════════════════════════════════════════════════════════════
 * ZERO vscode dependency — safe for both extension host AND
 * detached worker processes (ELECTRON_RUN_AS_NODE=1).
 *
 * All other modules should import paths from here, not re-define them.
 */

import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';

// ─── Platform Flags ──────────────────────────────────────────────────
export const isMac = process.platform === 'darwin';
export const isLinux = process.platform === 'linux';
export const isWindows = process.platform === 'win32';

// ─── Antigravity Application Paths ───────────────────────────────────

function resolveWindowsStateDb(): string {
    const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');
    const idePath = path.join(appData, 'Antigravity IDE', 'User', 'globalStorage', 'state.vscdb');
    if (fs.existsSync(idePath)) return idePath;
    return path.join(appData, 'Antigravity', 'User', 'globalStorage', 'state.vscdb');
}

/** Path to Antigravity's local state SQLite DB (conversation index, active account, etc.) */
export const STATE_DB_PATH = isMac
    ? path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'User', 'globalStorage', 'state.vscdb')
    : isLinux
        ? path.join(os.homedir(), '.config', 'Antigravity', 'User', 'globalStorage', 'state.vscdb')
        : isWindows
            ? resolveWindowsStateDb()
            : '';

/** Directory containing conversation .pb protobuf files */
export const CONVERSATIONS_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');

/** Directory containing conversation brain data (transcripts, artifacts) */
export const BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');

/**
 * ~/.gemini — Antigravity CLI/hub data root.
 * Post-2.x the auth provider is `agy.exe --hub`, which reads its credential
 * from this directory instead of adopting USS state.
 */
export const GEMINI_HOME = path.join(os.homedir(), '.gemini');

/** Active hub data dir (`--app_data_dir=antigravity`). */
export const AG_DATA_DIR = path.join(GEMINI_HOME, 'antigravity');

/**
 * Hub runtime state: one file per hub instance, `hub_<httpPort>.json`, holding
 * { pid, httpPort, httpsPort, csrfToken, lsVersion }. Stale files accumulate —
 * always pick the newest one whose pid is alive.
 */
export const HUB_DAEMON_DIR = path.join(AG_DATA_DIR, 'daemon');

/** OAuth credential file the hub reads ONCE at startup. */
export const STANDALONE_TOKEN_PATH = path.join(GEMINI_HOME, 'jetski-standalone-oauth-token');

/**
 * Sibling of the credential file. Some hub builds fall back to reading this
 * when the main file is missing, so the switch service keeps it IN SYNC with
 * the main file (it is not a rollback slot).
 */
export const STANDALONE_TOKEN_BACKUP_PATH = `${STANDALONE_TOKEN_PATH}.bak`;

/** Dedicated rollback copy of the previous credential (never read by the hub). */
export const STANDALONE_TOKEN_ROLLBACK_PATH = `${STANDALONE_TOKEN_PATH}.rollback.json`;

/**
 * Regex matching the process that currently owns auth/RPC.
 * Legacy: language_server_*; post-2.x: `agy --hub`.
 * (Every match still has to carry `--csrf_token` before it is accepted.)
 */
export const LS_PROCESS_REGEX = /language_server|agy(?:\.exe)?\s+--hub|--hub-port=/;

/** Ordered list of candidate cert paths for the local language server */
export const LS_CERT_PATHS: string[] = isMac
    ? [
        '/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/dist/languageServer/cert.pem',
    ]
    : isLinux
        ? [
            '/opt/antigravity/resources/app/extensions/antigravity/dist/languageServer/cert.pem',
            path.join(os.homedir(), '.local', 'share', 'antigravity', 'resources', 'app', 'extensions', 'antigravity', 'dist', 'languageServer', 'cert.pem'),
        ]
        : isWindows
            ? [
                path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Antigravity IDE', 'resources', 'app', 'extensions', 'antigravity', 'dist', 'languageServer', 'cert.pem'),
                path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Antigravity', 'resources', 'app', 'extensions', 'antigravity', 'dist', 'languageServer', 'cert.pem'),
            ]
            : [];

/** grep pattern to find the LS binary in `ps` output */
export const LS_PROCESS_GREP = isMac
    ? 'language_server_macos'
    : isLinux
        ? 'language_server_linux'
        : isWindows
            ? 'language_server_win'
            : 'language_server';

// ─── @vscode/sqlite3 Native Module Resolution ───────────────────────

/** 
 * Candidate app root paths for locating @vscode/sqlite3.
 * Tried in order: vscode.env.appRoot (injected at runtime), then platform defaults.
 */
const AG_APP_ROOT_CANDIDATES: string[] = isMac
    ? ['/Applications/Antigravity.app/Contents/Resources/app']
    : isLinux
        ? [
            '/opt/antigravity/resources/app',
            path.join(os.homedir(), '.local', 'share', 'antigravity', 'resources', 'app'),
        ]
        : isWindows
            ? [
                path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Antigravity IDE', 'resources', 'app'),
                path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Programs', 'Antigravity', 'resources', 'app'),
            ]
            : [];

let _sqlite3Cache: any = undefined; // undefined = not tried, null = failed, object = module

/**
 * Resolve and cache the @vscode/sqlite3 native module bundled with AG IDE.
 * Tries vscode.env.appRoot first (when called from extension host), then platform defaults.
 * Returns null if the module cannot be found.
 */
export function getSqlite3Module(appRoot?: string): any {
    if (_sqlite3Cache !== undefined) return _sqlite3Cache;

    const candidates = appRoot
        ? [appRoot, ...AG_APP_ROOT_CANDIDATES]
        : AG_APP_ROOT_CANDIDATES;

    for (const root of candidates) {
        try {
            _sqlite3Cache = require(path.join(root, 'node_modules', '@vscode', 'sqlite3'));
            return _sqlite3Cache;
        } catch { /* try next */ }
    }
    _sqlite3Cache = null;
    return null;
}
