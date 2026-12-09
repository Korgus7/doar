// Migrácia 023 – kľúčenka OpenPGP. NIKDY ju neupravuj; zmeny len novou migráciou.
//
// Verejné kľúče (vlastné aj adresátov). Súkromná časť vlastného kľúča NIE je v databáze – je
// v šifrovanom úložisku tajomstiev (`pgp:<odtlačok>:secret`), so zapnutým hlavným heslom aj ním zapečatená.
// emails a key_ids sú zoznamy oddelené medzerami (aj na začiatku a konci) – hľadanie cez LIKE '% x %'.
export default /* sql */ `
CREATE TABLE pgp_keys (
  fingerprint TEXT PRIMARY KEY,
  key_id TEXT NOT NULL,
  key_ids TEXT NOT NULL,
  user_ids_json TEXT NOT NULL,
  emails TEXT NOT NULL,
  algorithm TEXT NOT NULL DEFAULT '',
  created_at TEXT,
  expires_at TEXT,
  revoked INTEGER NOT NULL DEFAULT 0,
  has_secret INTEGER NOT NULL DEFAULT 0,
  public_armored TEXT NOT NULL,
  added_at TEXT NOT NULL
);
`
