/** Príloha s kľúčom OpenPGP (verejný kľúč odosielateľa). */
export function isKeyAttachment(filename: string, contentType: string): boolean {
  return /^application\/pgp-keys$/i.test(contentType) || (/\.(asc|key)$/i.test(filename) && !/signature/i.test(filename) && !/^encrypted\.asc$/i.test(filename))
}
