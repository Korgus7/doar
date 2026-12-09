import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as openpgp from 'openpgp'
import { openDb, type Db } from '../../src/core/store/db'
import { MemorySecrets } from '../../src/core/secrets'
import { PgpService } from '../../src/core/pgp/service'
import { setPgp } from '../../src/core/pgp/hooks'
import { composeMessage } from '../../src/core/mail/compose'
import { renderMessage, extractAttachments, indexInfo } from '../../src/core/mail/parse'
import { multipartParts, splitEntity, parseContentType, headerValue } from '../../src/core/pgp/mime'

let db: Db
let secrets: MemorySecrets
let pgp: PgpService

beforeEach(() => {
  db = openDb(':memory:')
  secrets = new MemorySecrets()
  pgp = new PgpService(db, secrets)
  setPgp(pgp)
})
afterEach(() => setPgp(null))

async function sample(opts: { to?: string; html?: boolean; attachment?: boolean } = {}): Promise<Buffer> {
  const { raw } = await composeMessage({
    from: { name: 'Alica', address: 'alice@doar.test' },
    to: [{ name: 'Bob', address: opts.to ?? 'bob@doar.test' }],
    cc: [],
    bcc: [],
    subject: 'Tajná porada',
    text: 'Stretneme sa o 9:00. Žltý kôň.\n',
    html: opts.html ? '<p>Stretneme sa o <b>9:00</b>. Žltý kôň.</p>' : null,
    attachments: opts.attachment ? [{ filename: 'plan.txt', content: Buffer.from('plán A\n') }] : []
  })
  return raw
}

describe('kľúčenka', () => {
  it('vytvorí vlastný kľúč – súkromná časť len v tajomstvách, nie v databáze', async () => {
    const k = await pgp.generate('Alica', 'alice@doar.test')
    expect(k.own).toBe(true)
    expect(k.emails).toEqual(['alice@doar.test'])
    expect(k.fingerprint).toMatch(/^[0-9A-F]{40}$/)
    const row = db.prepare('SELECT public_armored FROM pgp_keys').get() as { public_armored: string }
    expect(row.public_armored).toContain('BEGIN PGP PUBLIC KEY BLOCK')
    expect(JSON.stringify(db.prepare('SELECT * FROM pgp_keys').all())).not.toContain('PRIVATE KEY')
    expect(await secrets.get(`pgp:${k.fingerprint}:secret`)).toContain('BEGIN PGP PRIVATE KEY BLOCK')
  })

  it('import verejného kľúča a zamknutého súkromného kľúča (heslo kľúča)', async () => {
    const { privateKey, publicKey } = await openpgp.generateKey({ type: 'ecc', userIDs: [{ name: 'Bob', email: 'Bob@Doar.test' }], passphrase: 'tajne-heslo', format: 'armored' })
    const pub = await pgp.import(publicKey)
    expect(pub.imported[0]!.own).toBe(false)
    expect(pub.imported[0]!.emails).toEqual(['bob@doar.test'])

    expect(await pgp.import(privateKey)).toEqual({ imported: [], needPassphrase: true })
    await expect(pgp.import(privateKey, 'zle')).rejects.toMatchObject({ code: 'PGP_WRONG_PASSPHRASE' })
    const ok = await pgp.import(privateKey, 'tajne-heslo')
    expect(ok.imported[0]!.own).toBe(true)
    expect(pgp.list()).toHaveLength(1)
  })

  it('import z prílohy berie len verejnú časť', async () => {
    const { privateKey } = await openpgp.generateKey({ type: 'ecc', userIDs: [{ email: 'eva@doar.test' }], format: 'armored' })
    const r = await pgp.import(privateKey, undefined, { publicOnly: true })
    expect(r.imported[0]!.own).toBe(false)
  })

  it('záloha súkromného kľúča je zašifrovaná heslom zálohy', async () => {
    const k = await pgp.generate('', 'alice@doar.test')
    await expect(pgp.exportSecret(k.fingerprint, '123')).rejects.toMatchObject({ code: 'PGP_PASSPHRASE_SHORT' })
    const armored = await pgp.exportSecret(k.fingerprint, 'zaloha-heslo')
    const pk = await openpgp.readPrivateKey({ armoredKey: armored })
    expect(pk.isDecrypted()).toBe(false)
    await openpgp.decryptKey({ privateKey: pk, passphrase: 'zaloha-heslo' })
  })

  it('kontrola adresátov: chýbajúce kľúče a vlastný kľúč', async () => {
    await pgp.generate('', 'alice@doar.test')
    expect(pgp.check('alice@doar.test', ['Bob@doar.test', 'alice@doar.test'])).toEqual({ missing: ['bob@doar.test'], ownKey: true })
    expect(pgp.check('carol@doar.test', []).ownKey).toBe(false)
  })
})

describe('PGP/MIME', () => {
  it('podpísaná správa: overí sa podpis a zmena obsahu sa odhalí', async () => {
    await pgp.generate('Alica', 'alice@doar.test')
    const signed = await pgp.protect(await sample({ html: true, attachment: true }), { encrypt: false, sign: true, from: 'alice@doar.test', recipients: ['bob@doar.test'] })
    expect(parseContentType(headerValue(splitEntity(signed).headers, 'content-type')).type).toBe('multipart/signed')

    const r = await renderMessage(signed, null)
    expect(r.pgp).toMatchObject({ encrypted: false, signature: { state: 'valid', signer: 'Alica <alice@doar.test>', senderMismatch: false } })
    expect(r.subject).toBe('Tajná porada')
    expect(r.html).toContain('Žltý kôň')
    // Podpis nie je príloha pre používateľa; vlastná príloha áno.
    expect(r.attachments.map((a) => a.filename)).toEqual(['plan.txt'])

    const tampered = Buffer.from(signed.toString('latin1').replace('Stretneme sa o', 'Stretneme sa o 10:00 NIE'), 'latin1')
    const t = await renderMessage(tampered, null)
    expect(t.pgp?.signature?.state).toBe('invalid')
  })

  it('podpis od neznámeho kľúča', async () => {
    const other = new PgpService(openDb(':memory:'), new MemorySecrets())
    await other.generate('', 'alice@doar.test')
    const signed = await other.protect(await sample(), { encrypt: false, sign: true, from: 'alice@doar.test', recipients: [] })
    const r = await renderMessage(signed, null)
    expect(r.pgp?.signature?.state).toBe('unknownKey')
    expect(r.text).toContain('Žltý kôň')
  })

  it('zašifrovaná správa: adresát ju prečíta, odosielateľ tiež (Odoslané), iný nie', async () => {
    // Bob má vlastnú kľúčenku; Alica pozná jeho verejný kľúč.
    const bobDb = openDb(':memory:')
    const bob = new PgpService(bobDb, new MemorySecrets())
    const bobKey = await bob.generate('Bob', 'bob@doar.test')
    await pgp.import(bob.armored(bobKey.fingerprint))
    const alice = await pgp.generate('Alica', 'alice@doar.test')
    await bob.import(pgp.armored(alice.fingerprint))

    await expect(pgp.protect(await sample({ to: 'carol@doar.test' }), { encrypt: true, sign: true, from: 'alice@doar.test', recipients: ['carol@doar.test'] })).rejects.toMatchObject({
      code: 'PGP_MISSING_KEYS',
      missing: ['carol@doar.test']
    })

    const enc = await pgp.protect(await sample({ html: true, attachment: true }), { encrypt: true, sign: true, from: 'alice@doar.test', recipients: ['bob@doar.test'] })
    const s = enc.toString('latin1')
    expect(s).toContain('multipart/encrypted')
    expect(s).not.toContain('Žltý')
    expect(s).not.toContain('plan.txt')
    expect(s).toContain('Subject: =?UTF-8?') // predmet ostáva viditeľný

    // Odosielateľ (kópia v Odoslaných)
    const own = await renderMessage(enc, null)
    expect(own.pgp).toMatchObject({ encrypted: true, decrypted: true, signature: { state: 'valid' } })
    expect(own.html).toContain('Žltý kôň')

    // Adresát
    setPgp(bob)
    const r = await renderMessage(enc, null)
    expect(r.pgp).toMatchObject({ encrypted: true, decrypted: true, error: null, signature: { state: 'valid', signer: 'Alica <alice@doar.test>' } })
    expect(r.html).toContain('Žltý kôň')
    expect(r.attachments.map((a) => a.filename)).toEqual(['plan.txt'])
    const atts = await extractAttachments(enc)
    expect(atts[0]!.content.toString()).toBe('plán A\n')

    // Niekto bez kľúča
    setPgp(new PgpService(openDb(':memory:'), new MemorySecrets()))
    const x = await renderMessage(enc, null)
    expect(x.pgp).toMatchObject({ encrypted: true, decrypted: false, error: 'NO_KEY' })
    expect(x.attachments).toEqual([])
    expect(x.text).not.toContain('Žltý')
  })

  it('obsah zašifrovanej správy sa nedostane do vyhľadávania', async () => {
    await pgp.generate('', 'alice@doar.test')
    const enc = await pgp.protect(await sample({ to: 'alice@doar.test' }), { encrypt: true, sign: false, from: 'alice@doar.test', recipients: ['alice@doar.test'] })
    const info = await indexInfo(enc)
    expect(info.bodyText).not.toContain('Žltý')
  })

  it('inline PGP v texte (staršie programy)', async () => {
    const k = await pgp.generate('', 'alice@doar.test')
    const pub = await openpgp.readKey({ armoredKey: pgp.armored(k.fingerprint) })
    const armored = await openpgp.encrypt({ message: await openpgp.createMessage({ text: 'Ahoj inline svet' }), encryptionKeys: pub })
    const { raw } = await composeMessage({ from: { name: '', address: 'bob@doar.test' }, to: [{ name: '', address: 'alice@doar.test' }], cc: [], bcc: [], subject: 'x', text: `Text:\n${armored}` })
    const r = await renderMessage(raw, null)
    expect(r.pgp).toMatchObject({ encrypted: true, decrypted: true })
    expect(r.text).toContain('Ahoj inline svet')
    expect(r.text).not.toContain('BEGIN PGP MESSAGE')
  })

  it('rozdelenie multipart – CRLF pred oddeľovačom nepatrí časti', () => {
    const body = Buffer.from('preambula\r\n--b\r\nA: 1\r\n\r\nx\r\n--b\r\nB\r\n--b--\r\n')
    expect(multipartParts(body, 'b').map((p) => p.toString())).toEqual(['A: 1\r\n\r\nx', 'B'])
  })
})

describe('odoslanie a koncept so šifrovaním', () => {
  async function ctxWithAccount() {
    const { mkdtempSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { BlobStore } = await import('../../src/core/store/blobs')
    const { MailStore } = await import('../../src/core/store/mailstore')
    db.prepare(`INSERT INTO accounts(id,email,display_name,imap_host,imap_port,imap_security,smtp_host,smtp_port,smtp_security,username)
      VALUES (1,'alice@doar.test','Alica','i',993,'tls','s',465,'tls','alice')`).run()
    const blobs = new BlobStore(join(mkdtempSync(join(tmpdir(), 'doar-pgp-')), 'blobs'))
    const store = new MailStore(db)
    const sync = { get: () => undefined, draftDelayMs: 30_000 } as never
    return { db, blobs, store, sync, emit: () => {}, pgp }
  }

  it('compose.send: bez kľúča adresáta odmietne, s kľúčom uloží do fronty len zašifrované', async () => {
    const { sendCompose, prepareCompose } = await import('../../src/core/compose-service')
    const ctx = await ctxWithAccount()
    await pgp.generate('Alica', 'alice@doar.test')
    const input = { accountId: 1, to: 'bob@doar.test', cc: '', bcc: '', subject: 'S', text: 'Žltý kôň', replyToMessage: null, pgp: { encrypt: true, sign: true, attachKey: true } }
    await expect(sendCompose(ctx, input)).rejects.toMatchObject({ code: 'PGP_MISSING_KEYS' })
    expect(ctx.store.outboxRow(1)).toBeNull()

    const bob = new PgpService(openDb(':memory:'), new MemorySecrets())
    const bk = await bob.generate('Bob', 'bob@doar.test')
    await pgp.import(bob.armored(bk.fingerprint))
    const { outboxId } = await sendCompose(ctx, input)
    const raw = ctx.blobs.read(ctx.store.outboxRow(outboxId)!.blob_sha256)
    expect(raw.toString('latin1')).not.toContain('Žltý')
    const r = await renderMessage(raw, null)
    expect(r.pgp).toMatchObject({ encrypted: true, decrypted: true, signature: { state: 'valid' } })
    expect(r.text).toContain('Žltý kôň')
    // Vlastný verejný kľúč je vo vnútri ako príloha.
    expect(r.attachments.map((a) => a.contentType)).toContain('application/pgp-keys')

    // Bob dostane správu – vie ju prečítať aj overiť (Alicin kľúč má z prílohy).
    setPgp(bob)
    const atts = await extractAttachments(raw)
    await bob.import(atts.find((a) => a.contentType === 'application/pgp-keys')!.content, undefined, { publicOnly: true })
    const rb = await renderMessage(raw, null)
    expect(rb.pgp).toMatchObject({ decrypted: true, signature: { state: 'valid', signer: 'Alica <alice@doar.test>' } })
    setPgp(pgp)

    // Nová správa: bez predvoleného podpisu (nastavenie je vypnuté) a bez šifrovania.
    const pre = await prepareCompose({ ...ctx, archives: undefined } as never, 'new')
    expect(pre.pgp).toMatchObject({ encrypt: false, sign: false })
  })

  it('koncept so šifrovaním ide na server zašifrovaný vlastným kľúčom', async () => {
    const { buildDraftRaw } = await import('../../src/core/drafts')
    const ctx = await ctxWithAccount()
    await pgp.generate('Alica', 'alice@doar.test')
    const id = ctx.store.insertDraft({
      accountId: 1,
      messageId: '<d1@doar.test>',
      data: { to: 'bob@doar.test', cc: '', bcc: '', subject: 'K', text: 'Tajný koncept', replyToMessage: null, pgp: { encrypt: true, sign: true } },
      attachments: []
    })
    const raw = await buildDraftRaw(ctx.store, ctx.blobs, ctx.store.draft(id)!, { name: 'Alica', address: 'alice@doar.test' })
    expect(raw.toString('latin1')).not.toContain('Tajný')
    const r = await renderMessage(raw, null)
    expect(r.text).toContain('Tajný koncept')
  })
})
