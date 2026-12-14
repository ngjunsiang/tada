/**
 * Keyring-backed credential adapters (client-platform spec §2.2, §5.2).
 *
 * Normative: client apps MUST store their api key in the OS keyring via
 * these adapters; storing keys in plaintext config files is forbidden
 * (§2.2). This module is the ONLY path by which key material reaches
 * persistent storage.
 *
 * - `ElectronSafeStorageCredentialAdapter` — Electron `safeStorage`
 *   (Linux: kwallet/libsecret; macOS: Keychain; Windows: DPAPI). FAILS
 *   CLOSED when the selected backend is `basic_text` (plaintext) or
 *   encryption is unavailable — a vault full of plaintext is worse than
 *   no vault (§5.2 fail-closed defaults).
 * - `SecretToolCredentialAdapter` — `secret-tool` (libsecret CLI) for
 *   non-Electron Linux lanes. Shells out via `execFile`/`spawn` ONLY —
 *   no shell interpolation; the secret rides stdin, never argv.
 * - `MemoryCredentialAdapter` — in-memory, strictly for unit tests;
 *   never touches disk.
 */

import { promises as fsp } from 'node:fs'
import * as path from 'node:path'
import { spawn } from 'node:child_process'

import { AppkitError, CredentialBackendError } from './errors.js'

/** The one credential-lane contract every backend implements (§5.2). */
export interface CredentialAdapter {
  getSecret(key: string): Promise<string | null>
  setSecret(key: string, value: string): Promise<void>
  deleteSecret(key: string): Promise<void>
  backendName(): string
}

/** Minimal structural slice of Electron's `safeStorage` this adapter needs. */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  getSelectedStorageBackend?(): string | null
  encryptString(plainText: string): Uint8Array
  decryptString(encrypted: Uint8Array): string
}

async function atomicWriteFile(
  target: string,
  data: string,
  mode = 0o600,
): Promise<void> {
  const dir = path.dirname(target)
  await fsp.mkdir(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`)
  const fh = await fsp.open(tmp, 'w', mode)
  try {
    await fh.write(data)
    await fh.sync()
  } finally {
    await fh.close()
  }
  await fsp.rename(tmp, target)
}

function validateKey(key: string): string {
  if (typeof key !== 'string' || !key.trim()) {
    throw new AppkitError('credential key must be a non-empty string', 'invalid_credential_key')
  }
  if (key.length > 200 || /[\u0000-\u001f]/.test(key)) {
    throw new AppkitError('credential key has invalid length or control characters', 'invalid_credential_key')
  }
  return key
}

// ============================================================================
// Electron safeStorage
// ============================================================================

interface VaultFile {
  format: 'appkit-vault-1'
  secrets: Record<string, string>
}

export interface ElectronSafeStorageOptions {
  safeStorage: SafeStorageLike
  vaultPath: string
  /**
   * Test-only escape hatch: accept the `basic_text` (plaintext) backend.
   * NEVER set in production — production fails closed instead.
   */
  allowBasicTextForTesting?: boolean
}

export class ElectronSafeStorageCredentialAdapter implements CredentialAdapter {
  private readonly safeStorage: SafeStorageLike
  readonly vaultPath: string
  private readonly allowBasicTextForTesting: boolean

  constructor(opts: ElectronSafeStorageOptions) {
    if (!opts.safeStorage || typeof opts.safeStorage.encryptString !== 'function') {
      throw new AppkitError(
        'ElectronSafeStorageCredentialAdapter requires a safeStorage object',
        'invalid_safe_storage',
      )
    }
    this.safeStorage = opts.safeStorage
    this.vaultPath = opts.vaultPath
    this.allowBasicTextForTesting = opts.allowBasicTextForTesting ?? false
  }

  backendName(): string {
    const backend = this.safeStorage.getSelectedStorageBackend?.()
    return `electron-safe-storage:${backend ?? 'platform-default'}`
  }

  /** Fail closed on `basic_text` / unavailable encryption unless testing. */
  private assertSafeBackend(): void {
    const available = this.safeStorage.isEncryptionAvailable()
    const backend = this.safeStorage.getSelectedStorageBackend?.() ?? null
    if (!available) {
      if (this.allowBasicTextForTesting) return
      throw new CredentialBackendError(
        'safeStorage reports encryption unavailable — refusing to write ' +
          'key material at rest (fail closed, §5.2)',
        backend,
      )
    }
    if (backend === 'basic_text') {
      if (this.allowBasicTextForTesting) return
      throw new CredentialBackendError(
        'safeStorage backend degraded to basic_text (plaintext) — refusing ' +
          'to store key material in a plaintext vault (fail closed, §5.2)',
        backend,
      )
    }
  }

  private async readVault(): Promise<VaultFile> {
    try {
      const text = await fsp.readFile(this.vaultPath, 'utf8')
      const parsed = JSON.parse(text) as VaultFile
      if (parsed && typeof parsed === 'object' && parsed.secrets) return parsed
      return { format: 'appkit-vault-1', secrets: {} }
    } catch {
      return { format: 'appkit-vault-1', secrets: {} }
    }
  }

  async setSecret(key: string, value: string): Promise<void> {
    validateKey(key)
    if (typeof value !== 'string' || value.length === 0) {
      throw new AppkitError('secret value must be a non-empty string', 'invalid_credential_value')
    }
    this.assertSafeBackend()
    const encrypted = this.safeStorage.encryptString(value)
    const vault = await this.readVault()
    vault.format = 'appkit-vault-1'
    vault.secrets[key] = Buffer.from(
      encrypted.buffer,
      encrypted.byteOffset,
      encrypted.byteLength,
    ).toString('base64')
    // ONLY base64 ciphertext at rest, mode 0600, atomic write.
    await atomicWriteFile(this.vaultPath, JSON.stringify(vault))
  }

  async getSecret(key: string): Promise<string | null> {
    validateKey(key)
    this.assertSafeBackend()
    const vault = await this.readVault()
    const encoded = vault.secrets[key]
    if (!encoded) return null
    const encrypted = Buffer.from(encoded, 'base64')
    return this.safeStorage.decryptString(
      new Uint8Array(encrypted.buffer, encrypted.byteOffset, encrypted.byteLength),
    )
  }

  async deleteSecret(key: string): Promise<void> {
    validateKey(key)
    const vault = await this.readVault()
    if (!(key in vault.secrets)) return
    delete vault.secrets[key]
    await atomicWriteFile(this.vaultPath, JSON.stringify(vault))
  }
}

// ============================================================================
// secret-tool (libsecret CLI) — non-Electron Linux fallback lane
// ============================================================================

export interface SecretToolExec {
  (args: string[], input?: string): Promise<{ stdout: string; exitCode: number }>
}

function defaultExec(
  args: string[],
  input?: string,
): Promise<{ stdout: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn('secret-tool', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', (code) => {
      resolve({ stdout, exitCode: code ?? 1 })
    })
    if (input !== undefined) {
      child.stdin.end(input, 'utf8')
    } else {
      child.stdin.end()
    }
  })
}

export interface SecretToolOptions {
  /** Injectable executor — tests wire a fake; production uses real `secret-tool`. */
  exec?: SecretToolExec
  /** First attribute pair (attribute name + value) identifying the item. */
  attributes?: [string, string]
}

/**
 * `secret-tool` adapter. Storage: `secret-tool store --label=… <attrs…>`
 * with the secret piped on stdin; lookup: `secret-tool lookup <attrs…>`;
 * clear: `secret-tool clear <attrs…>`. No shell, no argv secret material.
 */
export class SecretToolCredentialAdapter implements CredentialAdapter {
  private readonly exec: SecretToolExec
  private readonly attributes: [string, string]

  constructor(opts: SecretToolOptions = {}) {
    this.exec = opts.exec ?? defaultExec
    this.attributes = opts.attributes ?? ['memogarden', 'client-app']
  }

  backendName(): string {
    return 'secret-tool'
  }

  private argv(extra: string[]): string[] {
    return [...this.attributes, ...extra]
  }

  async setSecret(key: string, value: string): Promise<void> {
    validateKey(key)
    if (typeof value !== 'string' || value.length === 0) {
      throw new AppkitError('secret value must be a non-empty string', 'invalid_credential_value')
    }
    // The secret rides stdin; argv carries only attributes + label.
    const { exitCode } = await this.exec(
      ['store', '--label=memogarden', ...this.argv([key])],
      value,
    )
    if (exitCode !== 0) {
      throw new AppkitError(
        `secret-tool store exited ${exitCode}`,
        'credential_backend_error',
      )
    }
  }

  async getSecret(key: string): Promise<string | null> {
    validateKey(key)
    const { stdout, exitCode } = await this.exec(['lookup', ...this.argv([key])])
    if (exitCode !== 0) {
      throw new AppkitError(
        `secret-tool lookup exited ${exitCode}`,
        'credential_backend_error',
      )
    }
    const value = stdout.replace(/\n$/, '')
    return value === '' ? null : value
  }

  async deleteSecret(key: string): Promise<void> {
    validateKey(key)
    const { exitCode } = await this.exec(['clear', ...this.argv([key])])
    if (exitCode !== 0) {
      throw new AppkitError(
        `secret-tool clear exited ${exitCode}`,
        'credential_backend_error',
      )
    }
  }
}

// ============================================================================
// Memory (unit tests only)
// ============================================================================

/** In-memory adapter — strictly for unit tests; never touches disk (§5.2). */
export class MemoryCredentialAdapter implements CredentialAdapter {
  private readonly secrets = new Map<string, string>()

  backendName(): string {
    return 'memory'
  }

  async getSecret(key: string): Promise<string | null> {
    return this.secrets.get(key) ?? null
  }

  async setSecret(key: string, value: string): Promise<void> {
    validateKey(key)
    this.secrets.set(key, value)
  }

  async deleteSecret(key: string): Promise<void> {
    this.secrets.delete(key)
  }
}
