import MailComposer from 'nodemailer/lib/mail-composer'
import addressparser from 'nodemailer/lib/addressparser'
import { randomUUID } from 'node:crypto'
import { htmlToPlain, parseOpen } from './parse'
import type { Address } from '../../shared/ipc'

/** Rozparsuje zoznam adries zadaný používateľom („Ján <jan@x.sk>, eva@y.sk“). Neplatné vráti zvlášť. */
export function parseAddressList(input: string): { valid: Address[]; invalid: string[] } {
  const valid: Address[] = []
  const invalid: string[] = []
  const flat = (list: ReturnType<typeof addressparser>): void => {
    for (const a of list) {
      if ('group' in a && Array.isArray(a.group)) flat(a.group)
      else if ('address' in a && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.address ?? '')) valid.push({ name: a.name ?? '', address: a.address! })
      else if (a.name || ('address' in a && a.address)) invalid.push(('address' in a && a.address) || a.name)
    }
  }
  flat(addressparser(input.replace(/;/g, ',')))
  return { valid, invalid }
}

export interface ComposeInput {
  from: Address
  to: Address[]
  cc: Address[]
  bcc: Address[]
  subject: string
  text: string
  inReplyTo?: string | null
  references?: string[]
  attachments?: { filename: string; content: Buffer; contentType?: string; cid?: string }[]
  /** Pevné Message-ID (koncept má rovnaké naprieč verziami); inak sa vytvorí nové. */
  messageId?: string
  /** Formátovaná podoba (už prečistené HTML na odoslanie). Text je potom alternatíva (multipart/alternative). */
  html?: string | null
  /** Dátum v hlavičke (odoslať neskôr = naplánovaný čas); inak teraz. */
  date?: Date
}

/**
 * Zloží správu. Vráti originál s hlavičkou Bcc (pre kópiu v Odoslaných – odosielateľ vidí, komu poslal skrytú kópiu)
 * a Message-ID. Na odoslanie sa Bcc odstráni (stripBcc), adresáti skrytej kópie idú len v obálke SMTP.
 */
export async function composeMessage(input: ComposeInput): Promise<{ raw: Buffer; messageId: string }> {
  const domain = input.from.address.split('@')[1] ?? 'doar.local'
  const messageId = input.messageId ?? `<${randomUUID()}@${domain}>`
  const mail = new MailComposer({
    from: input.from,
    to: input.to,
    cc: input.cc.length ? input.cc : undefined,
    bcc: input.bcc.length ? input.bcc : undefined,
    subject: input.subject,
    text: input.text,
    html: input.html ?? undefined,
    messageId,
    date: input.date ?? new Date(),
    inReplyTo: input.inReplyTo ?? undefined,
    references: input.references?.length ? input.references : undefined,
    textEncoding: 'quoted-printable',
    attachments: input.attachments?.map((a) => ({ filename: a.filename, content: a.content, contentType: a.contentType, ...(a.cid ? { cid: a.cid, contentDisposition: 'inline' as const } : {}) })),
    headers: { 'X-Mailer': 'Doar' }
  })
  const compiled = mail.compile()
  compiled.keepBcc = true
  const raw = await compiled.build()
  return { raw, messageId }
}

/** Odstráni hlavičku Bcc (vrátane pokračovacích riadkov) – správa sa tak dá bezpečne odoslať všetkým. */
export function stripBcc(raw: Buffer): Buffer {
  const s = raw.toString('latin1')
  const end = s.search(/\r?\n\r?\n/)
  const head = end < 0 ? s : s.slice(0, end)
  const rest = end < 0 ? '' : s.slice(end)
  const lines = head.split(/\r?\n/)
  const out: string[] = []
  let skipping = false
  for (const line of lines) {
    if (/^bcc:/i.test(line)) {
      skipping = true
      continue
    }
    if (skipping && /^[ \t]/.test(line)) continue
    skipping = false
    out.push(line)
  }
  return Buffer.from(out.join('\r\n') + rest, 'latin1')
}

/** Údaje z pôvodnej správy potrebné na odpoveď. */
export interface ReplySource {
  messageId: string | null
  references: string[]
  from: Address[]
  replyTo: Address[]
  to: Address[]
  cc: Address[]
  bcc: Address[]
  inReplyTo: string | null
  subject: string
  date: string | null
  text: string
  /** HTML pôvodnej správy (ak ho má) – na otvorenie konceptu z iného programu. */
  html: string | null
  /** Pôvodná správa bola zašifrovaná (OpenPGP) – odpoveď sa predvolene šifruje tiež. */
  encrypted: boolean
}

export async function replySource(raw: Buffer): Promise<ReplySource> {
  // Zašifrovaná správa sa na citáciu rozšifruje (len v pamäti).
  const { p, pgp } = await parseOpen(raw)
  const addrs = (a: typeof p.from | typeof p.to): Address[] => {
    const list = !a ? [] : Array.isArray(a) ? a : [a]
    return list.flatMap((o) => o.value.filter((v) => v.address).map((v) => ({ name: v.name ?? '', address: v.address! })))
  }
  const refs = typeof p.references === 'string' ? [p.references] : (p.references ?? [])
  return {
    messageId: p.messageId ?? null,
    references: refs,
    from: addrs(p.from),
    replyTo: addrs(p.replyTo),
    to: addrs(p.to),
    cc: addrs(p.cc),
    bcc: addrs(p.bcc),
    inReplyTo: p.inReplyTo ?? null,
    subject: p.subject ?? '',
    date: p.date ? p.date.toISOString() : null,
    // Správa len v HTML: text na citáciu si odvodíme sami (rovnako ako náhľad v zozname).
    html: typeof p.html === 'string' && p.html.trim() ? p.html : null,
    text: (typeof p.text === 'string' && p.text.trim() ? p.text : typeof p.html === 'string' ? htmlToPlain(p.html) : '').replace(/\r\n/g, '\n'),
    encrypted: !!pgp?.encrypted
  }
}

/** Nové Message-ID v doméne odosielateľa. */
export function newMessageId(fromAddress: string): string {
  return `<${randomUUID()}@${fromAddress.split('@')[1] ?? 'doar.local'}>`
}

/** „Fwd:“ len raz (aj keď predmet už má Fwd:/Fw:/PD:/WG:). */
export function forwardSubject(subject: string): string {
  const s = subject.trim()
  return /^(fwd?|pd|wg|tr|rv|vs)\s*:/i.test(s) ? s : `Fwd: ${s}`
}

/** „Re:“ len raz, aj keď pôvodný predmet už nejakú predponu má (Re:, RE:, Odp:, AW:, Fwd:…). */
export function replySubject(subject: string): string {
  const s = subject.trim()
  return /^(re|odp|aw|sv|vs)\s*(\[\d+\])?\s*:/i.test(s) ? s : `Re: ${s}`
}
