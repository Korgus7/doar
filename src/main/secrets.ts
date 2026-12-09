import { safeStorage } from 'electron'
import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { MasterVault } from './master'

/**
 * Úložisko tajomstiev (heslá, tokeny, AI kľúče, súkromné kľúče PGP).
 * Šifruje cez safeStorage (Windows DPAPI, macOS Keychain, Linux libsecret).
 * Do súboru ide len šifrovaný text v base64, nikdy otvorený text.
 * So zapnutým hlavným heslom sa hodnota pred šifrovaním systému ešte zapečatí (MasterVault).
 */
export class SecretStore {
  private cache: Record<string, string> | null = null

  constructor(
    private readonly file: string,
    private readonly vault?: MasterVault
  ) {}

  /** Je k dispozícii skutočné šifrovanie operačného systému? */
  async status(): Promise<{ available: boolean; backend: string }> {
    const available = await safeStorage.isAsyncEncryptionAvailable()
    let backend = process.platform === 'win32' ? 'dpapi' : process.platform === 'darwin' ? 'keychain' : 'unknown'
    if (process.platform === 'linux') {
      try {
        backend = safeStorage.getSelectedStorageBackend()
      } catch {
        backend = 'unknown'
      }
    }
    // Na Linuxe "basic_text" znamená len pevný kľúč v kóde – nepovažujeme za bezpečné.
    const secure = available && backend !== 'basic_text' && backend !== 'unknown'
    return { available: secure, backend }
  }

  private load(): Record<string, string> {
    if (this.cache) return this.cache
    this.cache = existsSync(this.file) ? (JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, string>) : {}
    return this.cache
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.cache ?? {}), { mode: 0o600 })
    renameSync(tmp, this.file)
  }

  /** Hodnota po dešifrovaní systémom (ešte zapečatená hlavným heslom, ak je zapnuté). */
  private async rawGet(key: string): Promise<string | null> {
    const enc = this.load()[key]
    if (!enc) return null
    const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(enc, 'base64'))
    // Systém zmenil kľúč (napr. po aktualizácii) – uložiť znova novým kľúčom.
    if (shouldReEncrypt) await this.rawSet(key, result)
    return result
  }

  private async rawSet(key: string, value: string): Promise<void> {
    this.load()[key] = (await safeStorage.encryptStringAsync(value)).toString('base64')
    this.save()
  }

  async get(key: string): Promise<string | null> {
    const v = await this.rawGet(key)
    if (v === null) return null
    if (!this.vault || !this.vault.isSealed(v)) return v
    return this.vault.open(v)
  }

  async set(key: string, value: string): Promise<void> {
    if (!(await this.status()).available) {
      throw new Error('SECURE_STORAGE_UNAVAILABLE')
    }
    await this.rawSet(key, this.vault ? this.vault.seal(value) : value)
  }

  delete(key: string): void {
    delete this.load()[key]
    this.save()
  }

  /**
   * Po zapnutí hlavného hesla zapečatí všetky tajomstvá (seal = true), pred vypnutím ich odpečatí.
   * Hodnoty sa najprv všetky prečítajú – ak niečo zlyhá, súbor sa nezmení.
   */
  async reseal(seal: boolean): Promise<void> {
    if (!this.vault) return
    const plain = new Map<string, string>()
    for (const key of Object.keys(this.load())) {
      const v = await this.rawGet(key)
      if (v !== null) plain.set(key, this.vault.isSealed(v) ? this.vault.open(v) : v)
    }
    const next: Record<string, string> = {}
    for (const [key, v] of plain) next[key] = (await safeStorage.encryptStringAsync(seal ? this.vault.seal(v) : v)).toString('base64')
    this.cache = next
    this.save()
  }

  /** Zabudnuté hlavné heslo: zapečatené tajomstvá sú nečitateľné – zmažú sa (nezapečatené ostanú). */
  async dropSealed(): Promise<number> {
    let dropped = 0
    for (const key of Object.keys(this.load())) {
      let sealed = true
      try {
        const v = await this.rawGet(key)
        sealed = v === null || (this.vault?.isSealed(v) ?? false)
      } catch {
        sealed = true
      }
      if (sealed) {
        delete this.load()[key]
        dropped++
      }
    }
    this.save()
    return dropped
  }
}
