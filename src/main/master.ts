import { createCipheriv, createDecipheriv, randomBytes, scrypt as scryptCb } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Hlavné heslo (voliteľné). Bez electronu – testovateľné v čistom Node.js.
 *
 * - Z hesla sa cez scrypt odvodí kľúč, ktorý zabalí náhodný dátový kľúč (AES-256-GCM).
 * - Dátovým kľúčom sa šifrujú tajomstvá (heslá kont, tokeny, AI kľúče, súkromné kľúče PGP)
 *   ešte predtým, než ich zašifruje systém (DPAPI). Bez hlavného hesla sa k nim nedá dostať ani
 *   pod tým istým používateľom Windows.
 * - Zmena hesla len znova zabalí dátový kľúč; tajomstvá sa neprešifrovávajú.
 * - Heslo sa nikde neukladá. V súbore je len soľ, parametre a zabalený kľúč.
 */

/** Predpona zapečateného tajomstva (pred šifrovaním systému). Bežné heslo sa takto nezačína. */
export const SEALED_PREFIX = '\u0001doar-m1:'

export const IDLE_CHOICES = [0, 5, 15, 30, 60] as const
export type IdleMinutes = (typeof IDLE_CHOICES)[number]

export interface MasterOptions {
  /** Zamknúť po nečinnosti počítača (minúty); 0 = nie. */
  idleMinutes: IdleMinutes
  /** Zamknúť, keď sa zamkne počítač (Win+L) alebo prejde do spánku. */
  lockWithSystem: boolean
}

interface MasterFile {
  v: 1
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string }
  /** Dátový kľúč zabalený kľúčom z hesla: iv | tag | šifra (base64). */
  wrapped: string
  options: MasterOptions
}

const KDF = { N: 1 << 16, r: 8, p: 1 }
const MIN_LENGTH = 6

function scrypt(password: string, salt: Buffer, p: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCb(password.normalize('NFC'), salt, 32, { N: p.N, r: p.r, p: p.p, maxmem: 256 * 1024 * 1024 }, (e, key) => (e ? reject(e) : resolve(key)))
  )
}

function seal(key: Buffer, plain: Buffer): Buffer {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([c.update(plain), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), ct])
}

function open(key: Buffer, data: Buffer): Buffer {
  if (data.length < 28) throw new Error('MASTER_CORRUPT')
  const d = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
  d.setAuthTag(data.subarray(12, 28))
  return Buffer.concat([d.update(data.subarray(28)), d.final()])
}

function err(code: string): Error {
  return Object.assign(new Error(code), { code })
}

export class MasterVault {
  private file: MasterFile | null
  /** Odomknutý dátový kľúč (len v pamäti). */
  private key: Buffer | null = null
  private failures = 0
  private blockedUntil = 0

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now
  ) {
    this.file = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as MasterFile) : null
  }

  get enabled(): boolean {
    return this.file !== null
  }

  /** Hlavné heslo je zapnuté a dátový kľúč ešte nie je v pamäti (od spustenia nebolo zadané). */
  get needsPassword(): boolean {
    return this.enabled && this.key === null
  }

  get options(): MasterOptions {
    return this.file?.options ?? { idleMinutes: 0, lockWithSystem: false }
  }

  static validPassword(pw: unknown): pw is string {
    return typeof pw === 'string' && pw.length >= MIN_LENGTH && pw.length <= 1024
  }

  private write(f: MasterFile): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, JSON.stringify(f), { mode: 0o600 })
    renameSync(tmp, this.path)
    this.file = f
  }

  private async wrapKey(password: string, dataKey: Buffer, options: MasterOptions): Promise<MasterFile> {
    const salt = randomBytes(16)
    const k = await scrypt(password, salt, KDF)
    return { v: 1, kdf: { name: 'scrypt', ...KDF, salt: salt.toString('base64') }, wrapped: seal(k, dataKey).toString('base64'), options }
  }

  private async unwrap(password: string): Promise<Buffer | null> {
    const f = this.file
    if (!f) return null
    const k = await scrypt(password, Buffer.from(f.kdf.salt, 'base64'), f.kdf)
    try {
      return open(k, Buffer.from(f.wrapped, 'base64'))
    } catch {
      return null
    }
  }

  /** Po niekoľkých zlých pokusoch sa čaká (sekundy), aby sa heslo nedalo rýchlo hádať. */
  waitSeconds(): number {
    return Math.max(0, Math.ceil((this.blockedUntil - this.now()) / 1000))
  }

  /** Overí heslo a odomkne dátový kľúč. */
  async unlock(password: string): Promise<boolean> {
    if (!this.file) return true
    if (this.waitSeconds() > 0) throw err('MASTER_WAIT')
    const key = typeof password === 'string' ? await this.unwrap(password) : null
    if (!key) {
      this.failures++
      if (this.failures >= 3) this.blockedUntil = this.now() + Math.min(60, 2 ** (this.failures - 3) * 5) * 1000
      return false
    }
    this.failures = 0
    this.blockedUntil = 0
    this.key = key
    return true
  }

  /** Overí heslo bez zmeny stavu (zmena hesla, vypnutie). */
  async check(password: string): Promise<boolean> {
    if (!this.file) return false
    if (this.waitSeconds() > 0) throw err('MASTER_WAIT')
    const ok = (await this.unwrap(password)) !== null
    if (!ok) {
      this.failures++
      if (this.failures >= 3) this.blockedUntil = this.now() + Math.min(60, 2 ** (this.failures - 3) * 5) * 1000
    } else this.failures = 0
    return ok
  }

  /** Zapne hlavné heslo: nový dátový kľúč. Tajomstvá treba potom zapečatiť (SecretStore.reseal). */
  async enable(password: string, options?: Partial<MasterOptions>): Promise<void> {
    if (this.file) throw err('MASTER_ALREADY')
    if (!MasterVault.validPassword(password)) throw err('MASTER_TOO_SHORT')
    const key = randomBytes(32)
    this.write(await this.wrapKey(password, key, { idleMinutes: 0, lockWithSystem: false, ...options }))
    this.key = key
  }

  async change(current: string, next: string): Promise<void> {
    if (!this.file) throw err('MASTER_OFF')
    if (!MasterVault.validPassword(next)) throw err('MASTER_TOO_SHORT')
    const key = await this.unwrap(current)
    if (!key) throw err('MASTER_WRONG')
    this.write(await this.wrapKey(next, key, this.file.options))
    this.key = key
  }

  /** Vypne hlavné heslo (súbor zmizne). Tajomstvá treba predtým odpečatiť. */
  disable(): void {
    rmSync(this.path, { force: true })
    this.file = null
    this.key = null
  }

  setOptions(o: Partial<MasterOptions>): MasterOptions {
    if (!this.file) throw err('MASTER_OFF')
    const idle = (IDLE_CHOICES as readonly number[]).includes(Number(o.idleMinutes)) ? (Number(o.idleMinutes) as IdleMinutes) : this.file.options.idleMinutes
    const next: MasterOptions = { idleMinutes: idle, lockWithSystem: typeof o.lockWithSystem === 'boolean' ? o.lockWithSystem : this.file.options.lockWithSystem }
    this.write({ ...this.file, options: next })
    return next
  }

  /** Zabudnuté heslo: súbor sa zmaže; zapečatené tajomstvá sú tým nečitateľné (SecretStore ich zmaže). */
  reset(): void {
    this.disable()
    this.failures = 0
    this.blockedUntil = 0
  }

  isSealed(value: string): boolean {
    return value.startsWith(SEALED_PREFIX)
  }

  seal(value: string): string {
    if (!this.file) return value
    if (!this.key) throw err('LOCKED')
    return SEALED_PREFIX + seal(this.key, Buffer.from(value, 'utf8')).toString('base64')
  }

  open(value: string): string {
    if (!this.isSealed(value)) return value
    if (!this.key) throw err('LOCKED')
    return open(this.key, Buffer.from(value.slice(SEALED_PREFIX.length), 'base64')).toString('utf8')
  }

}
