import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// safeStorage z Electronu nahradíme jednoduchou „šifrou“ (obrátenie bajtov) – testuje sa vrstva hlavného hesla.
vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (s: string) => Buffer.from(s, 'utf8').reverse(),
    decryptStringAsync: async (b: Buffer) => ({ result: Buffer.from(b).reverse().toString('utf8'), shouldReEncrypt: false })
  }
}))

const { SecretStore } = await import('../../src/main/secrets')
const { MasterVault } = await import('../../src/main/master')

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doar-secrets-'))
})

describe('tajomstvá s hlavným heslom', () => {
  it('zapnutie zapečatí existujúce tajomstvá, vypnutie ich vráti', async () => {
    const vault = new MasterVault(join(dir, 'master.json'))
    const s = new SecretStore(join(dir, 'secrets.json'), vault)
    await s.set('account:1:password', 'heslo-kontu')
    await vault.enable('hlavne-heslo')
    await s.reseal(true)
    const file = readFileSync(join(dir, 'secrets.json'), 'utf8')
    expect(Buffer.from(JSON.parse(file)['account:1:password'], 'base64').reverse().toString()).toMatch(/^\u0001doar-m1:/)

    // Nový štart: bez hesla sa tajomstvo nedá prečítať.
    const v2 = new MasterVault(join(dir, 'master.json'))
    const s2 = new SecretStore(join(dir, 'secrets.json'), v2)
    await expect(s2.get('account:1:password')).rejects.toThrow('LOCKED')
    expect(await v2.unlock('hlavne-heslo')).toBe(true)
    expect(await s2.get('account:1:password')).toBe('heslo-kontu')
    await s2.set('ai:key', 'sk-123')
    expect(await s2.get('ai:key')).toBe('sk-123')

    await s2.reseal(false)
    v2.disable()
    const s3 = new SecretStore(join(dir, 'secrets.json'), new MasterVault(join(dir, 'master.json')))
    expect(await s3.get('account:1:password')).toBe('heslo-kontu')
    expect(await s3.get('ai:key')).toBe('sk-123')
  })

  it('zabudnuté heslo: zapečatené tajomstvá sa zmažú', async () => {
    const vault = new MasterVault(join(dir, 'master.json'))
    const s = new SecretStore(join(dir, 'secrets.json'), vault)
    await vault.enable('hlavne-heslo')
    await s.set('account:1:password', 'x')
    const v2 = new MasterVault(join(dir, 'master.json'))
    const s2 = new SecretStore(join(dir, 'secrets.json'), v2)
    expect(await s2.dropSealed()).toBe(1)
    v2.reset()
    expect(await s2.get('account:1:password')).toBeNull()
  })
})
