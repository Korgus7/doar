/**
 * Malý pomocník na štruktúru MIME pre PGP/MIME (RFC 3156). Pracuje s bajtmi presne tak, ako sú v správe –
 * podpis sa overuje nad nezmeneným obsahom prvej časti multipart/signed.
 */

export interface HeaderLine {
  /** Názov hlavičky (pôvodný zápis). */
  key: string
  /** Celý riadok aj s pokračovaniami (bez koncového CRLF). */
  line: string
}

export interface Entity {
  headers: HeaderLine[]
  /** Telo (za prázdnym riadkom). */
  body: Buffer
}

const CRLF2 = Buffer.from('\r\n\r\n')
const LF2 = Buffer.from('\n\n')

/** Rozdelí entitu na hlavičky a telo. Bajty tela sa nemenia. */
export function splitEntity(raw: Buffer): Entity {
  const a = raw.indexOf(CRLF2)
  const b = raw.indexOf(LF2)
  let headEnd: number
  let bodyStart: number
  if (a >= 0 && (b < 0 || a <= b)) {
    headEnd = a
    bodyStart = a + 4
  } else if (b >= 0) {
    headEnd = b
    bodyStart = b + 2
  } else {
    headEnd = raw.length
    bodyStart = raw.length
  }
  const head = raw.subarray(0, headEnd).toString('latin1')
  const headers: HeaderLine[] = []
  for (const l of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(l) && headers.length) headers[headers.length - 1]!.line += `\r\n${l}`
    else if (l.includes(':')) headers.push({ key: l.slice(0, l.indexOf(':')).trim(), line: l })
  }
  return { headers, body: raw.subarray(bodyStart) }
}

export function headerValue(headers: HeaderLine[], name: string): string | null {
  const h = headers.find((x) => x.key.toLowerCase() === name.toLowerCase())
  return h ? h.line.slice(h.line.indexOf(':') + 1).replace(/\r?\n[ \t]+/g, ' ').trim() : null
}

export interface ContentType {
  type: string
  params: Record<string, string>
}

/** „multipart/signed; boundary="x"; protocol=…“ → typ a parametre (názvy malými písmenami). */
export function parseContentType(value: string | null): ContentType {
  if (!value) return { type: 'text/plain', params: {} }
  const parts: string[] = []
  let cur = ''
  let quoted = false
  for (const ch of value) {
    if (ch === '"') quoted = !quoted
    if (ch === ';' && !quoted) {
      parts.push(cur)
      cur = ''
    } else cur += ch
  }
  parts.push(cur)
  const params: Record<string, string> = {}
  for (const p of parts.slice(1)) {
    const i = p.indexOf('=')
    if (i < 0) continue
    let v = p.slice(i + 1).trim()
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\(.)/g, '$1')
    params[p.slice(0, i).trim().toLowerCase()] = v
  }
  return { type: (parts[0] ?? '').trim().toLowerCase(), params }
}

export function contentTypeOf(raw: Buffer): ContentType {
  return parseContentType(headerValue(splitEntity(raw).headers, 'content-type'))
}

/**
 * Časti multipart tela – bajty presne medzi oddeľovačmi. CRLF pred oddeľovačom patrí oddeľovaču (RFC 2046),
 * do časti sa nepočíta.
 */
export function multipartParts(body: Buffer, boundary: string): Buffer[] {
  const s = body.toString('latin1')
  const delim = `--${boundary}`
  const parts: Buffer[] = []
  // Začiatky riadkov s oddeľovačom.
  const starts: number[] = []
  let pos = 0
  while (pos <= s.length) {
    const i = s.indexOf(delim, pos)
    if (i < 0) break
    if (i === 0 || s[i - 1] === '\n') starts.push(i)
    pos = i + delim.length
  }
  for (let k = 0; k < starts.length; k++) {
    const at = starts[k]!
    if (s.startsWith(`${delim}--`, at)) break
    const lineEnd = s.indexOf('\n', at)
    if (lineEnd < 0) break
    const from = lineEnd + 1
    const next = starts[k + 1]
    if (next === undefined) break
    let to = next
    if (s[to - 1] === '\n') to--
    if (s[to - 1] === '\r') to--
    parts.push(body.subarray(from, Math.max(from, to)))
  }
  return parts
}

/** Kanonický tvar pre podpis: všetky konce riadkov CRLF. */
export function toCrlf(b: Buffer): Buffer {
  return Buffer.from(b.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1')
}

const CONTENT_HEADERS = /^(content-|mime-version$)/i

/**
 * Nová správa: hlavičky obálky (Od, Komu, Predmet…) z pôvodnej správy a obsah (MIME entita) z vnútra
 * podpísanej alebo zašifrovanej časti. `subject` = chránený predmet z vnútra (ak ho odosielateľ skryl).
 */
export function rebuild(outer: HeaderLine[], inner: Buffer, opts: { subject?: string | null } = {}): Buffer {
  const innerEntity = splitEntity(inner)
  const head: string[] = []
  for (const h of outer) {
    if (CONTENT_HEADERS.test(h.key)) continue
    if (opts.subject && h.key.toLowerCase() === 'subject') continue
    head.push(h.line)
  }
  if (opts.subject) head.push(`Subject: ${opts.subject.replace(/[\r\n]+/g, ' ')}`)
  head.push('MIME-Version: 1.0')
  for (const h of innerEntity.headers) if (CONTENT_HEADERS.test(h.key) && !/^mime-version$/i.test(h.key)) head.push(h.line)
  if (!innerEntity.headers.some((h) => /^content-type$/i.test(h.key))) head.push('Content-Type: text/plain; charset=us-ascii')
  return Buffer.concat([Buffer.from(head.join('\r\n') + '\r\n\r\n', 'latin1'), innerEntity.body])
}

/** Hlavičky obálky (bez Content-* a MIME-Version) – pre zabalenie podpísanej/zašifrovanej správy. */
export function envelopeHeaders(raw: Buffer): { envelope: HeaderLine[]; content: Buffer } {
  const e = splitEntity(raw)
  const envelope = e.headers.filter((h) => !CONTENT_HEADERS.test(h.key))
  const contentHead = e.headers.filter((h) => CONTENT_HEADERS.test(h.key) && !/^mime-version$/i.test(h.key)).map((h) => h.line)
  const content = Buffer.concat([Buffer.from(contentHead.join('\r\n') + '\r\n\r\n', 'latin1'), e.body])
  return { envelope, content }
}
