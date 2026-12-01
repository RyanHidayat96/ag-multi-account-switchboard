/**
 * OS Keyring Store — cross-platform read/write/delete for Antigravity's
 * standalone OAuth credential (matching zalando/go-keyring format).
 *
 * ZERO vscode dependency — usable from workers and standalone tests.
 *
 * - Windows: Generic Credential `gemini:antigravity` via advapi32 CredReadW/CredWriteW.
 *            Payloads are piped over stdin (never passed in argv).
 * - macOS:   Keychain (`security find-generic-password` / `add-generic-password`).
 * - Linux:   Secret Service (`secret-tool lookup` / `store`).
 */

import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import { createLogger } from '../utils/logger';

const execFileAsync = promisify(execFile);
const log = createLogger('KeyringStore');

export const DEFAULT_KEYRING_SERVICE = 'gemini';
export const DEFAULT_KEYRING_USER = 'antigravity';
export const DEFAULT_WIN_TARGET = `${DEFAULT_KEYRING_SERVICE}:${DEFAULT_KEYRING_USER}`;
/** Win32 CRED_MAX_CREDENTIAL_BLOB_SIZE is 2560 bytes; leave safety margin. */
export const MAX_WIN_CRED_BYTES = 2500;

const KEYRING_EXEC_TIMEOUT_MS = 6_000;

export interface KeyringTarget {
    service?: string;
    user?: string;
}

function resolveTarget(target?: KeyringTarget): { service: string; user: string; winTarget: string } {
    const service = target?.service || DEFAULT_KEYRING_SERVICE;
    const user = target?.user || DEFAULT_KEYRING_USER;
    return { service, user, winTarget: `${service}:${user}` };
}

/**
 * Shared Win32 advapi32 P/Invoke definition (no `unsafe` blocks).
 * Layout matches CREDENTIALW on x64 and x86 Windows.
 */
const WIN_CRED_CSHARP = `
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class AgyWinCred {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct CREDENTIAL {
        public uint Flags;
        public uint Type;
        public string TargetName;
        public string Comment;
        public long LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public string TargetAlias;
        public string UserName;
    }

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CredRead(string target, uint type, uint reservedFlag, out IntPtr credentialPtr);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CredWrite(ref CREDENTIAL userCredential, uint flags);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CredDelete(string target, uint type, uint flags);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern void CredFree(IntPtr cred);

    public static string ReadUtf8(string target) {
        IntPtr credPtr;
        if (!CredRead(target, 1, 0, out credPtr)) return null;
        try {
            CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(credPtr, typeof(CREDENTIAL));
            if (cred.CredentialBlob == IntPtr.Zero || cred.CredentialBlobSize == 0) return "";
            byte[] bytes = new byte[cred.CredentialBlobSize];
            Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);
            return Encoding.UTF8.GetString(bytes);
        } finally {
            CredFree(credPtr);
        }
    }

    public static int WriteUtf8(string target, string user, string secret) {
        byte[] bytes = Encoding.UTF8.GetBytes(secret ?? "");
        IntPtr blob = IntPtr.Zero;
        try {
            if (bytes.Length > 0) {
                blob = Marshal.AllocHGlobal(bytes.Length);
                Marshal.Copy(bytes, 0, blob, bytes.Length);
            }
            CREDENTIAL cred = new CREDENTIAL();
            cred.Type = 1; // CRED_TYPE_GENERIC
            cred.TargetName = target;
            cred.UserName = user;
            cred.Persist = 2; // CRED_PERSIST_LOCAL_MACHINE
            cred.CredentialBlobSize = (uint)bytes.Length;
            cred.CredentialBlob = blob;
            if (!CredWrite(ref cred, 0)) {
                return Marshal.GetLastWin32Error();
            }
            return 0;
        } finally {
            if (blob != IntPtr.Zero) Marshal.FreeHGlobal(blob);
        }
    }
}
`;

function psQuote(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}

function runPowerShellStdin(script: string, stdinPayload?: string): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
        const child = spawn(
            'powershell',
            ['-NoProfile', '-NonInteractive', '-Command', script],
            { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
        );

        let stdout = '';
        let stderr = '';
        let settled = false;
        const finish = (code: number) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        };

        const timer = setTimeout(() => {
            try { child.kill(); } catch { /* ignore */ }
            finish(-1);
        }, KEYRING_EXEC_TIMEOUT_MS);

        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('error', (err) => { stderr += err.message; finish(-1); });
        child.on('close', (code) => finish(code ?? -1));

        if (stdinPayload !== undefined) {
            child.stdin.write(stdinPayload, 'utf8');
        }
        child.stdin.end();
    });
}

/** Read raw secret string from OS keyring (`null` when missing or unreadable). */
export async function readKeyringRaw(target?: KeyringTarget): Promise<string | null> {
    const { service, user, winTarget } = resolveTarget(target);

    if (process.platform === 'win32') {
        const script = [
            '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
            `Add-Type -TypeDefinition @'\n${WIN_CRED_CSHARP}\n'@`,
            `$val = [AgyWinCred]::ReadUtf8(${psQuote(winTarget)})`,
            'if ($null -ne $val) { [Console]::Out.Write($val) } else { exit 2 }',
        ].join('\n');
        const res = await runPowerShellStdin(script);
        if (res.code === 0) return res.stdout;
        if (res.code !== 2 && res.stderr.trim()) {
            log.warn(`readKeyringRaw(${winTarget}) failed (code=${res.code}): ${res.stderr.trim().slice(0, 160)}`);
        }
        return null;
    }

    if (process.platform === 'darwin') {
        try {
            const { stdout } = await execFileAsync(
                'security',
                ['find-generic-password', '-s', service, '-a', user, '-w'],
                { timeout: KEYRING_EXEC_TIMEOUT_MS, encoding: 'utf8' },
            );
            return stdout.replace(/\r?\n$/, '');
        } catch {
            return null;
        }
    }

    if (process.platform === 'linux') {
        try {
            const { stdout } = await execFileAsync(
                'secret-tool',
                ['lookup', 'service', service, 'username', user],
                { timeout: KEYRING_EXEC_TIMEOUT_MS, encoding: 'utf8' },
            );
            return stdout.replace(/\r?\n$/, '') || null;
        } catch {
            return null;
        }
    }

    return null;
}

/** Write raw secret string to OS keyring (`false` on failure or size overflow). */
export async function writeKeyringRaw(secret: string, target?: KeyringTarget): Promise<boolean> {
    const { service, user, winTarget } = resolveTarget(target);
    if (!secret) {
        log.warn(`writeKeyringRaw(${winTarget}): refusing empty payload`);
        return false;
    }

    if (process.platform === 'win32') {
        const byteLen = Buffer.byteLength(secret, 'utf8');
        if (byteLen > MAX_WIN_CRED_BYTES) {
            log.warn(`writeKeyringRaw(${winTarget}): payload ${byteLen}B exceeds ${MAX_WIN_CRED_BYTES}B cap`);
            return false;
        }

        const script = [
            '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
            `Add-Type -TypeDefinition @'\n${WIN_CRED_CSHARP}\n'@`,
            '$raw = [Console]::In.ReadToEnd()',
            `$err = [AgyWinCred]::WriteUtf8(${psQuote(winTarget)}, ${psQuote(user)}, $raw)`,
            'if ($err -ne 0) { [Console]::Error.Write("Win32Err=$err"); exit 1 }',
        ].join('\n');
        const res = await runPowerShellStdin(script, secret);
        if (res.code === 0) return true;
        log.warn(`writeKeyringRaw(${winTarget}) failed (code=${res.code}): ${res.stderr.trim().slice(0, 160)}`);
        return false;
    }

    if (process.platform === 'darwin') {
        // Use `security -i` so the secret is sent over stdin rather than argv.
        return new Promise((resolve) => {
            const child = spawn('security', ['-i'], { stdio: ['pipe', 'pipe', 'pipe'] });
            const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(false); }, KEYRING_EXEC_TIMEOUT_MS);
            child.on('error', () => { clearTimeout(timer); resolve(false); });
            child.on('close', (code) => { clearTimeout(timer); resolve(code === 0); });
            const escaped = secret.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
            child.stdin.write(`add-generic-password -U -s "${service}" -a "${user}" -w "${escaped}"\n`);
            child.stdin.end();
        });
    }

    if (process.platform === 'linux') {
        return new Promise((resolve) => {
            const child = spawn(
                'secret-tool',
                ['store', `--label=${service}`, 'service', service, 'username', user],
                { stdio: ['pipe', 'pipe', 'pipe'] },
            );
            const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(false); }, KEYRING_EXEC_TIMEOUT_MS);
            child.on('error', () => { clearTimeout(timer); resolve(false); });
            child.on('close', (code) => { clearTimeout(timer); resolve(code === 0); });
            child.stdin.write(secret, 'utf8');
            child.stdin.end();
        });
    }

    return false;
}

/** Delete an entry from OS keyring (used for isolated test cleanup). */
export async function deleteKeyringEntry(target?: KeyringTarget): Promise<boolean> {
    const { service, user, winTarget } = resolveTarget(target);

    if (process.platform === 'win32') {
        const script = [
            `Add-Type -TypeDefinition @'\n${WIN_CRED_CSHARP}\n'@`,
            `$ok = [AgyWinCred]::CredDelete(${psQuote(winTarget)}, 1, 0)`,
            'if (-not $ok) { exit 1 }',
        ].join('\n');
        const res = await runPowerShellStdin(script);
        return res.code === 0;
    }

    if (process.platform === 'darwin') {
        try {
            await execFileAsync('security', ['delete-generic-password', '-s', service, '-a', user], { timeout: KEYRING_EXEC_TIMEOUT_MS });
            return true;
        } catch {
            return false;
        }
    }

    if (process.platform === 'linux') {
        try {
            await execFileAsync('secret-tool', ['clear', 'service', service, 'username', user], { timeout: KEYRING_EXEC_TIMEOUT_MS });
            return true;
        } catch {
            return false;
        }
    }

    return false;
}
