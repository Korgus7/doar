import type { PgpStatus } from '../../shared/ipc'

/**
 * Prepojenie čítania pošty (mail/parse) s OpenPGP bez priamej závislosti: jadro pri štarte zaregistruje
 * PgpService; testy a nástroje bez kľúčenky ho nemusia mať (správy sa potom zobrazia tak, ako prišli).
 */
export interface PgpReader {
  unwrapMime(raw: Buffer): Promise<{ raw: Buffer; status: PgpStatus } | null>
  unwrapInline(text: string, sender: string | null): Promise<{ text: string; status: PgpStatus } | null>
}

export interface PgpDraftWriter {
  encryptDraft(raw: Buffer, fromEmail: string): Promise<Buffer>
}

let reader: PgpReader | null = null
let draftWriter: PgpDraftWriter | null = null

export function setPgp(r: (PgpReader & PgpDraftWriter) | null): void {
  reader = r
  draftWriter = r
}

export function pgpReader(): PgpReader | null {
  return reader
}

export function pgpDraftWriter(): PgpDraftWriter | null {
  return draftWriter
}
