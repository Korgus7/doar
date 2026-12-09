import * as openpgp from 'openpgp'
import { randomBytes } from 'node:crypto'
import type { Db } from '../store/db'
import type { Secrets } from '../secrets'
import type { PgpKeyInfo, PgpSignature, PgpStatus } from '../../shared/ipc'
import { contentTypeOf, envelopeHeaders, headerValue, multipartParts, parseContentType, rebuild, splitEntity, toCrlf } from './mime'
import { logger } from '../log'

/**
 * OpenPGP v Doare (knižnica openpgp.js, LGPL-3.0).
 *
 * - Kľúčenka: verejné kľúče v databáze (pgp_keys), súkromné časti v šifrovanom úložisku tajomstiev.
 *   Súkromný kľúč sa ukladá odomknutý (bez hesla kľúča) – chráni ho šifrovanie systému a hlavné heslo.
 * - Odosielanie: PGP/MIME (RFC 3156) – multipart/signed alebo multipart/encrypted (podpis vo vnútri).
 *   Zašifruje sa aj pre odosielateľa, aby si vedel prečítať kópiu v Odoslaných.
 * - Čítanie: PGP/MIME aj staršie „inline“ PGP v texte. Rozšifrovaný obsah sa nikam neukladá – len zobrazí.
 */

const log = logger('pgp')

function err(code: string, message: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), { code, ...extra })
}

const secretKey = (fpr: string): string => `pgp:${fpr}:secret`

interface KeyRow {
  fingerprint: string
  key_id: string
  key_ids: string
  user_ids_json: string
  emails: string
  algorithm: string
  created_at: string | null
  expires_at: string | null
  revoked: number
  has_secret: number
  public_armored: string
}

const emailOf = (uid: string): string | null => /<([^<>\s]+@[^<>\s]+)>\s*$/.exec(uid)?.[1]?.toLowerCase() ?? (/^[^\s<>]+@[^\s<>]+$/.test(uid.trim()) ? uid.trim().toLowerCase() : null)

function rowToInfo(r: KeyRow): PgpKeyInfo {
  return {
    fingerprint: r.fingerprint,
    keyId: r.key_id,
    userIds: JSON.parse(r.user_ids_json) as string[],
    emails: r.emails.trim() ? r.emails.trim().split(' ') : [],
    own: r.has_secret === 1,
    created: r.created_at,
    expires: r.expires_at,
    expired: !!r.expires_at && Date.parse(r.expires_at) < Date.now(),
    revoked: r.revoked === 1,
    algorithm: r.algorithm
  }
}

function algorithmName(k: openpgp.Key): string {
  const a = k.getAlgorithmInfo() as { algorithm: string; curve?: string; bits?: number }
  if (a.curve) return `ECC ${a.curve.replace(/Legacy$/i, '')}`
  if (a.bits) return `${a.algorithm.replace(/(Encrypt|Sign)$/i, '').toUpperCase()} ${a.bits}`
  return a.algorithm
}

/** Riadok tabuľky z kľúča (verejné údaje). */
async function describe(k: openpgp.Key): Promise<Omit<KeyRow, 'has_secret'>> {
  const userIds = k.getUserIDs()
  const emails = [...new Set(userIds.map(emailOf).filter((e): e is string => !!e))]
  const exp = await k.getExpirationTime().catch(() => null)
  const revoked = await k.isRevoked().catch(() => false)
  return {
    fingerprint: k.getFingerprint().toUpperCase(),
    key_id: k.getKeyID().toHex().toUpperCase(),
    key_ids: ` ${k.getKeyIDs().map((id) => id.toHex().toUpperCase()).join(' ')} `,
    user_ids_json: JSON.stringify(userIds),
    emails: emails.length ? ` ${emails.join(' ')} ` : ' ',
    algorithm: algorithmName(k),
    created_at: k.getCreationTime().toISOString(),
    expires_at: exp instanceof Date ? exp.toISOString() : null,
    revoked: revoked ? 1 : 0,
    public_armored: k.toPublic().armor()
  }
}

/** Kľúče z textu (ASCII armor, aj viac blokov) alebo binárneho súboru. */
async function readAnyKeys(data: Buffer | string): Promise<openpgp.Key[]> {
  const text = typeof data === 'string' ? data : data.toString('utf8')
  const blocks = [...text.matchAll(/-----BEGIN PGP (PUBLIC|PRIVATE) KEY BLOCK-----[\s\S]*?-----END PGP \1 KEY BLOCK-----/g)].map((m) => m[0])
  if (blocks.length) {
    const out: openpgp.Key[] = []
    for (const b of blocks) out.push(...(await openpgp.readKeys({ armoredKeys: b })))
    return out
  }
  if (typeof data !== 'string') {
    try {
      return await openpgp.readKeys({ binaryKeys: new Uint8Array(data) })
    } catch {
      // nie je to binárny kľúč
    }
  }
  throw err('PGP_NO_KEYS', 'V súbore nie je kľúč OpenPGP')
}

export interface ProtectOptions {
  encrypt: boolean
  sign: boolean
  /** Odosielateľ (vlastný kľúč na podpis a kópiu v Odoslaných). */
  from: string
  /** Všetci adresáti (Komu, Kópia, Skrytá kópia). */
  recipients: string[]
}

export class PgpService {
  constructor(
    private readonly db: Db,
    private readonly secrets: Secrets
  ) {}

  // ——— kľúčenka ———

  list(): PgpKeyInfo[] {
    const rows = this.db.prepare('SELECT * FROM pgp_keys ORDER BY has_secret DESC, emails, fingerprint').all() as unknown as KeyRow[]
    return rows.map(rowToInfo)
  }

  private row(fpr: string): KeyRow | null {
    return (this.db.prepare('SELECT * FROM pgp_keys WHERE fingerprint = ?').get(String(fpr).toUpperCase()) as unknown as KeyRow | undefined) ?? null
  }

  private save(d: Omit<KeyRow, 'has_secret'>, hasSecret: boolean): void {
    this.db
      .prepare(
        `INSERT INTO pgp_keys (fingerprint, key_id, key_ids, user_ids_json, emails, algorithm, created_at, expires_at, revoked, has_secret, public_armored, added_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(fingerprint) DO UPDATE SET key_id = excluded.key_id, key_ids = excluded.key_ids, user_ids_json = excluded.user_ids_json,
           emails = excluded.emails, algorithm = excluded.algorithm, created_at = excluded.created_at, expires_at = excluded.expires_at,
           revoked = excluded.revoked, has_secret = max(pgp_keys.has_secret, excluded.has_secret), public_armored = excluded.public_armored`
      )
      .run(d.fingerprint, d.key_id, d.key_ids, d.user_ids_json, d.emails, d.algorithm, d.created_at, d.expires_at, d.revoked, hasSecret ? 1 : 0, d.public_armored, new Date().toISOString())
  }

  /** Nový vlastný kľúč (ECC Curve25519, bez obmedzenia platnosti). */
  async generate(name: string, email: string): Promise<PgpKeyInfo> {
    const addr = String(email ?? '').trim()
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(addr)) throw err('INVALID_EMAIL', 'Neplatná adresa')
    const nm = String(name ?? '').replace(/[<>\r\n]/g, '').trim().slice(0, 200)
    if (!(await this.secrets.available())) throw err('SECURE_STORAGE_UNAVAILABLE', 'Šifrované úložisko nie je dostupné')
    const { privateKey } = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [nm ? { name: nm, email: addr } : { email: addr }], format: 'object' })
    const d = await describe(privateKey)
    await this.secrets.set(secretKey(d.fingerprint), privateKey.armor())
    this.save(d, true)
    log.info('vytvorený kľúč', { keyId: d.key_id })
    return rowToInfo(this.row(d.fingerprint)!)
  }

  /**
   * Import kľúčov. Zamknutý súkromný kľúč sa odomkne heslom kľúča (passphrase); bez neho sa vráti needPassphrase
   * a neimportuje sa nič.
   */
  async import(data: Buffer | string, passphrase?: string, opts: { publicOnly?: boolean } = {}): Promise<{ imported: PgpKeyInfo[]; needPassphrase: boolean }> {
    let keys = await readAnyKeys(data)
    if (opts.publicOnly) keys = keys.map((k) => (k.isPrivate() ? k.toPublic() : k))
    // Najprv overiť, že sa dajú odomknúť všetky súkromné kľúče – import je všetko alebo nič.
    const ready: { key: openpgp.Key; secret: openpgp.PrivateKey | null }[] = []
    for (const k of keys) {
      if (!k.isPrivate()) {
        ready.push({ key: k, secret: null })
        continue
      }
      let pk = k as openpgp.PrivateKey
      if (!pk.isDecrypted()) {
        if (!passphrase) return { imported: [], needPassphrase: true }
        try {
          pk = await openpgp.decryptKey({ privateKey: pk, passphrase })
        } catch {
          throw err('PGP_WRONG_PASSPHRASE', 'Nesprávne heslo kľúča')
        }
      }
      ready.push({ key: k, secret: pk })
    }
    if (ready.some((r) => r.secret) && !(await this.secrets.available())) throw err('SECURE_STORAGE_UNAVAILABLE', 'Šifrované úložisko nie je dostupné')
    const out: PgpKeyInfo[] = []
    for (const r of ready) {
      const d = await describe(r.key)
      if (r.secret) await this.secrets.set(secretKey(d.fingerprint), r.secret.armor())
      this.save(d, !!r.secret)
      out.push(rowToInfo(this.row(d.fingerprint)!))
    }
    log.info('importované kľúče', { count: out.length })
    return { imported: out, needPassphrase: false }
  }

  armored(fpr: string): string {
    const r = this.row(fpr)
    if (!r) throw err('NOT_FOUND', 'Kľúč neexistuje')
    return r.public_armored
  }

  /** Súkromný kľúč na zálohu – zašifrovaný heslom, ktoré zadá používateľ. */
  async exportSecret(fpr: string, passphrase: string): Promise<string> {
    if (typeof passphrase !== 'string' || passphrase.length < 6) throw err('PGP_PASSPHRASE_SHORT', 'Heslo zálohy je príliš krátke')
    const pk = await this.secretOf(fpr)
    if (!pk) throw err('NOT_FOUND', 'Súkromný kľúč neexistuje')
    const enc = await openpgp.encryptKey({ privateKey: pk, passphrase })
    return enc.armor()
  }

  async delete(fpr: string): Promise<void> {
    const r = this.row(fpr)
    if (!r) return
    if (r.has_secret) await this.secrets.delete(secretKey(r.fingerprint))
    this.db.prepare('DELETE FROM pgp_keys WHERE fingerprint = ?').run(r.fingerprint)
  }

  private async secretOf(fpr: string): Promise<openpgp.PrivateKey | null> {
    const armored = await this.secrets.get(secretKey(String(fpr).toUpperCase()))
    if (!armored) return null
    return openpgp.readPrivateKey({ armoredKey: armored })
  }

  /** Použiteľný kľúč pre adresu (nie odvolaný, nie s uplynutou platnosťou); najnovší. */
  private rowsFor(email: string, ownOnly = false): KeyRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM pgp_keys WHERE emails LIKE ? ESCAPE '\\' ${ownOnly ? 'AND has_secret = 1' : ''} ORDER BY has_secret DESC, created_at DESC`)
      .all(`% ${email.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)} %`) as unknown as KeyRow[]
    return rows.filter((r) => !r.revoked && !(r.expires_at && Date.parse(r.expires_at) < Date.now()))
  }

  /** Kontrola pred odoslaním. */
  check(fromEmail: string, emails: string[]): { missing: string[]; ownKey: boolean } {
    const uniq = [...new Set(emails.map((e) => String(e).trim().toLowerCase()).filter(Boolean))]
    return { missing: uniq.filter((e) => !this.rowsFor(e).length), ownKey: this.rowsFor(fromEmail, true).length > 0 }
  }

  private async ownSecret(fromEmail: string): Promise<openpgp.PrivateKey> {
    const r = this.rowsFor(fromEmail, true)[0]
    const pk = r ? await this.secretOf(r.fingerprint) : null
    if (!pk) throw err('PGP_NO_OWN_KEY', `Konto ${fromEmail} nemá vlastný kľúč OpenPGP`)
    return pk
  }

  /** Vlastný verejný kľúč ako príloha (OpenPGP_0x….asc). */
  ownPublicAttachment(fromEmail: string): { filename: string; content: Buffer; contentType: string } | null {
    const r = this.rowsFor(fromEmail, true)[0]
    if (!r) return null
    return { filename: `OpenPGP_0x${r.key_id}.asc`, content: Buffer.from(r.public_armored, 'utf8'), contentType: 'application/pgp-keys' }
  }

  // ——— odosielanie ———

  /**
   * Podpíše a/alebo zašifruje hotovú správu (PGP/MIME). Hlavičky obálky (Od, Komu, Predmet…) ostanú,
   * obsah aj s prílohami ide dovnútra.
   */
  async protect(raw: Buffer, o: ProtectOptions): Promise<Buffer> {
    if (!o.encrypt && !o.sign) return raw
    const from = o.from.toLowerCase()
    const signingKey = o.sign ? await this.ownSecret(from) : null
    const { envelope, content } = envelopeHeaders(raw)
    const inner = toCrlf(content)
    const boundary = `doar-pgp-${randomBytes(12).toString('hex')}`
    let ct: string
    let body: string
    if (o.encrypt) {
      const missing = this.check(from, o.recipients).missing
      if (missing.length) throw err('PGP_MISSING_KEYS', `Chýba verejný kľúč: ${missing.join(', ')}`, { missing })
      const own = this.rowsFor(from, true)[0] ?? this.rowsFor(from)[0]
      const emails = [...new Set(o.recipients.map((e) => e.toLowerCase()))]
      const rows = emails.map((e) => this.rowsFor(e)[0]!)
      if (own) rows.push(own)
      const encryptionKeys: openpgp.Key[] = []
      const seen = new Set<string>()
      for (const r of rows) {
        if (seen.has(r.fingerprint)) continue
        seen.add(r.fingerprint)
        encryptionKeys.push(await openpgp.readKey({ armoredKey: r.public_armored }))
      }
      const armored = await openpgp.encrypt({
        message: await openpgp.createMessage({ binary: new Uint8Array(inner) }),
        encryptionKeys,
        ...(signingKey ? { signingKeys: signingKey } : {}),
        format: 'armored'
      })
      ct = `multipart/encrypted; protocol="application/pgp-encrypted"; boundary="${boundary}"`
      body =
        `This is an OpenPGP/MIME encrypted message (RFC 4880 and 3156)\r\n` +
        `--${boundary}\r\nContent-Type: application/pgp-encrypted\r\nContent-Description: PGP/MIME version identification\r\n\r\nVersion: 1\r\n\r\n` +
        `--${boundary}\r\nContent-Type: application/octet-stream; name="encrypted.asc"\r\nContent-Description: OpenPGP encrypted message\r\nContent-Disposition: inline; filename="encrypted.asc"\r\n\r\n` +
        `${String(armored).replace(/\r?\n/g, '\r\n')}\r\n--${boundary}--\r\n`
    } else {
      const sig = await openpgp.sign({ message: await openpgp.createMessage({ binary: new Uint8Array(inner) }), signingKeys: signingKey!, detached: true, format: 'armored' })
      ct = `multipart/signed; micalg=pgp-sha512; protocol="application/pgp-signature"; boundary="${boundary}"`
      body =
        `This is an OpenPGP/MIME signed message (RFC 4880 and 3156)\r\n` +
        `--${boundary}\r\n` +
        inner.toString('latin1') +
        `\r\n--${boundary}\r\nContent-Type: application/pgp-signature; name="OpenPGP_signature.asc"\r\nContent-Description: OpenPGP digital signature\r\nContent-Disposition: attachment; filename="OpenPGP_signature.asc"\r\n\r\n` +
        `${String(sig).replace(/\r?\n/g, '\r\n')}\r\n--${boundary}--\r\n`
    }
    const head = [...envelope.map((h) => h.line), 'MIME-Version: 1.0', `Content-Type: ${ct}`].join('\r\n')
    return Buffer.from(`${head}\r\n\r\n${body}`, 'latin1')
  }

  // ——— čítanie ———

  private async verificationKeys(ids: string[]): Promise<{ keys: openpgp.Key[]; rows: KeyRow[] }> {
    const rows: KeyRow[] = []
    for (const id of ids) {
      const r = this.db.prepare('SELECT * FROM pgp_keys WHERE key_ids LIKE ?').get(`% ${id.toUpperCase()} %`) as unknown as KeyRow | undefined
      if (r && !rows.some((x) => x.fingerprint === r.fingerprint)) rows.push(r)
    }
    const keys: openpgp.Key[] = []
    for (const r of rows) keys.push(await openpgp.readKey({ armoredKey: r.public_armored }))
    return { keys, rows }
  }

  private async decryptionKeys(ids: string[]): Promise<openpgp.PrivateKey[]> {
    const out: openpgp.PrivateKey[] = []
    const seen = new Set<string>()
    for (const id of ids) {
      // Šifrovanie „pre koho“ (anonymný adresát má ID 0000…) – skúsia sa všetky vlastné kľúče.
      const rows = /^0+$/.test(id)
        ? (this.db.prepare('SELECT * FROM pgp_keys WHERE has_secret = 1').all() as unknown as KeyRow[])
        : ((this.db.prepare('SELECT * FROM pgp_keys WHERE has_secret = 1 AND key_ids LIKE ?').all(`% ${id.toUpperCase()} %`) as unknown as KeyRow[]))
      for (const r of rows) {
        if (seen.has(r.fingerprint)) continue
        seen.add(r.fingerprint)
        const pk = await this.secretOf(r.fingerprint).catch(() => null)
        if (pk) out.push(pk)
      }
    }
    return out
  }

  /** Výsledok overenia podpisov (prvý podpis; správy s viacerými podpisármi sú zriedkavé). */
  private async signatureStatus(
    sigs: { keyID: openpgp.KeyID; verified: Promise<true> }[],
    rows: KeyRow[],
    sender: string | null
  ): Promise<PgpSignature | null> {
    const s = sigs[0]
    if (!s) return null
    const keyId = s.keyID.toHex().toUpperCase()
    const row = rows.find((r) => r.key_ids.includes(` ${keyId} `)) ?? null
    let state: PgpSignature['state']
    if (!row) {
      // Výsledok sa nečaká – bez kľúča by to bola len chyba „kľúč nenájdený“.
      s.verified.catch(() => {})
      state = 'unknownKey'
    } else {
      try {
        await s.verified
        state = 'valid'
      } catch {
        state = 'invalid'
      }
    }
    const signer = row ? ((JSON.parse(row.user_ids_json) as string[])[0] ?? null) : null
    const senderMismatch = !!row && !!sender && !row.emails.includes(` ${sender.toLowerCase()} `)
    return { state, keyId, signer, senderMismatch }
  }

  /**
   * PGP/MIME: rozšifruje alebo overí správu. Vráti novú (dočasnú) podobu správy na zobrazenie a stav;
   * null = nie je to PGP/MIME.
   */
  async unwrapMime(raw: Buffer): Promise<{ raw: Buffer; status: PgpStatus } | null> {
    const ct = contentTypeOf(raw)
    const proto = (ct.params['protocol'] ?? '').toLowerCase()
    const boundary = ct.params['boundary']
    if (!boundary) return null
    const isEnc = ct.type === 'multipart/encrypted' && proto === 'application/pgp-encrypted'
    const isSig = ct.type === 'multipart/signed' && proto === 'application/pgp-signature'
    if (!isEnc && !isSig) return null
    const outer = splitEntity(raw)
    const sender = /<?([^\s<>]+@[^\s<>]+)>?\s*$/.exec(headerValue(outer.headers, 'from') ?? '')?.[1] ?? null
    const parts = multipartParts(outer.body, boundary)

    if (isSig) {
      const [signed, sigPart] = parts
      if (!signed || !sigPart) return null
      const sigText = splitEntity(sigPart).body.toString('latin1')
      let status: PgpStatus = { encrypted: false, decrypted: false, error: null, signature: null }
      try {
        const signature = await openpgp.readSignature({ armoredSignature: sigText })
        const ids = signature.getSigningKeyIDs().map((id) => id.toHex())
        const { keys, rows } = await this.verificationKeys(ids)
        const r = await openpgp.verify({ message: await openpgp.createMessage({ binary: new Uint8Array(toCrlf(signed)) }), signature, verificationKeys: keys, expectSigned: false })
        status.signature = await this.signatureStatus(r.signatures as never, rows, sender)
      } catch (e) {
        log.warn('podpis sa nepodarilo overiť', { error: e })
        status = { ...status, signature: { state: 'invalid', keyId: '', signer: null, senderMismatch: false } }
      }
      return { raw: rebuild(outer.headers, signed), status }
    }

    // Zašifrovaná: druhá časť je ASCII armor so správou.
    const encPart = parts.find((p) => /-----BEGIN PGP MESSAGE-----/.test(p.toString('latin1')))
    if (!encPart) return { raw, status: { encrypted: true, decrypted: false, error: 'FAILED', signature: null } }
    const armored = /-----BEGIN PGP MESSAGE-----[\s\S]*?-----END PGP MESSAGE-----/.exec(splitEntity(encPart).body.toString('latin1'))?.[0]
    if (!armored) return { raw, status: { encrypted: true, decrypted: false, error: 'FAILED', signature: null } }
    const dec = await this.decryptArmored(armored, sender)
    if (!dec.data) return { raw: placeholder(outer.headers), status: dec.status }
    const inner = stripLegacyDisplay(Buffer.from(dec.data))
    const protectedSubject = headerValue(splitEntity(inner).headers, 'subject')
    const outerSubject = headerValue(outer.headers, 'subject') ?? ''
    // Chránený predmet (Thunderbird a iné skryjú pravý predmet ako „...“) – zobrazí sa ten z vnútra.
    const subject = protectedSubject && protectedSubject !== outerSubject ? protectedSubject : null
    return { raw: rebuild(outer.headers, inner, { subject }), status: dec.status }
  }

  private async decryptArmored(armored: string, sender: string | null): Promise<{ data: Uint8Array | null; status: PgpStatus }> {
    let message: openpgp.Message<openpgp.MaybeStream<Uint8Array>>
    try {
      message = await openpgp.readMessage({ armoredMessage: armored })
    } catch {
      return { data: null, status: { encrypted: true, decrypted: false, error: 'FAILED', signature: null } }
    }
    const ids = message.getEncryptionKeyIDs().map((id) => id.toHex())
    const decryptionKeys = await this.decryptionKeys(ids)
    if (!decryptionKeys.length) return { data: null, status: { encrypted: true, decrypted: false, error: 'NO_KEY', signature: null } }
    try {
      const first = await openpgp.decrypt({ message, decryptionKeys, format: 'binary', expectSigned: false })
      const sigIds = first.signatures.map((s) => s.keyID.toHex())
      let signature: PgpSignature | null = null
      if (sigIds.length) {
        // Podpis vo vnútri: overiť ešte raz s verejnými kľúčmi podpisujúcich (ak ich poznáme).
        const { keys, rows } = await this.verificationKeys(sigIds)
        const again = keys.length
          ? await openpgp.decrypt({ message: await openpgp.readMessage({ armoredMessage: armored }), decryptionKeys, verificationKeys: keys, format: 'binary', expectSigned: false })
          : first
        signature = await this.signatureStatus(again.signatures as never, rows, sender)
      }
      return { data: first.data as Uint8Array, status: { encrypted: true, decrypted: true, error: null, signature } }
    } catch (e) {
      log.warn('správu sa nepodarilo rozšifrovať', { error: e })
      return { data: null, status: { encrypted: true, decrypted: false, error: 'FAILED', signature: null } }
    }
  }

  /** Staršie „inline“ PGP priamo v texte správy. */
  async unwrapInline(text: string, sender: string | null): Promise<{ text: string; status: PgpStatus } | null> {
    const msg = /-----BEGIN PGP MESSAGE-----[\s\S]*?-----END PGP MESSAGE-----/.exec(text)?.[0]
    if (msg) {
      const dec = await this.decryptArmored(msg.replace(/\r?\n/g, '\n'), sender)
      if (!dec.data) return { text, status: dec.status }
      return { text: text.replace(msg, Buffer.from(dec.data).toString('utf8')), status: dec.status }
    }
    const signed = /-----BEGIN PGP SIGNED MESSAGE-----[\s\S]*?-----END PGP SIGNATURE-----/.exec(text)?.[0]
    if (!signed) return null
    try {
      const cm = await openpgp.readCleartextMessage({ cleartextMessage: signed.replace(/\r?\n/g, '\n') })
      const ids = cm.getSigningKeyIDs().map((id) => id.toHex())
      const { keys, rows } = await this.verificationKeys(ids)
      const r = await openpgp.verify({ message: cm, verificationKeys: keys, expectSigned: false })
      const signature = await this.signatureStatus(r.signatures as never, rows, sender)
      return { text: text.replace(signed, cm.getText()), status: { encrypted: false, decrypted: false, error: null, signature } }
    } catch {
      return { text, status: { encrypted: false, decrypted: false, error: null, signature: { state: 'invalid', keyId: '', signer: null, senderMismatch: false } } }
    }
  }

  /** Koncept zašifrovanej správy na server – zašifrovaný len vlastným kľúčom. Bez kľúča ostane nezmenený. */
  async encryptDraft(raw: Buffer, fromEmail: string): Promise<Buffer> {
    if (!this.rowsFor(fromEmail, true).length) return raw
    return this.protect(raw, { encrypt: true, sign: false, from: fromEmail, recipients: [] })
  }
}

/** Nerozšifrovaná správa: zobrazí sa prázdny text (stav povie rozhranie), nie „encrypted.asc“ ako príloha. */
function placeholder(outer: { key: string; line: string }[]): Buffer {
  return rebuild(outer, Buffer.from('Content-Type: text/plain; charset=utf-8\r\n\r\n', 'latin1'))
}

/**
 * Thunderbird pridáva do zašifrovanej správy časť text/rfc822-headers s chránenými hlavičkami
 * („legacy display“) – v Doare by vyzerala ako príloha. Odstráni sa.
 */
function stripLegacyDisplay(inner: Buffer): Buffer {
  const e = splitEntity(inner)
  const ct = parseContentType(headerValue(e.headers, 'content-type'))
  if (!ct.type.startsWith('multipart/') || !ct.params['boundary']) return inner
  const parts = multipartParts(e.body, ct.params['boundary'])
  const keep = parts.filter((p) => {
    const pct = parseContentType(headerValue(splitEntity(p).headers, 'content-type'))
    return !(pct.type === 'text/rfc822-headers' && pct.params['protected-headers'])
  })
  if (keep.length === parts.length) return inner
  const b = ct.params['boundary']
  const body = keep.map((p) => `--${b}\r\n${p.toString('latin1')}\r\n`).join('') + `--${b}--\r\n`
  const head = e.headers.map((h) => h.line).join('\r\n')
  return Buffer.concat([Buffer.from(`${head}\r\n\r\n`, 'latin1'), Buffer.from(body, 'latin1')])
}
