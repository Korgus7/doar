import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MasterVault, SEALED_PREFIX } from '../../src/main/master'

let path: string
beforeEach(() => {
  path = join(mkdtempSync(join(tmpdir(), 'doar-master-')), 'master.json')
})

describe('hlavné heslo', () => {
  it('bez zapnutia nič nepečatí', () => {
    const v = new MasterVault(path)
    expect(v.enabled).toBe(false)
    expect(v.seal('heslo')).toBe('heslo')
  })

  it('zapnutie, zapečatenie, odomknutie po reštarte', async () => {
    const v = new MasterVault(path)
    await expect(v.enable('12345')).rejects.toMatchObject({ code: 'MASTER_TOO_SHORT' })
    await v.enable('správne-heslo')
    const sealed = v.seal('heslo-ku-kontu')
    expect(sealed.startsWith(SEALED_PREFIX)).toBe(true)
    expect(readFileSync(path, 'utf8')).not.toContain('správne-heslo')

    const after = new MasterVault(path)
    expect(after.needsPassword).toBe(true)
    expect(() => after.open(sealed)).toThrow('LOCKED')
    expect(await after.unlock('zlé')).toBe(false)
    expect(await after.unlock('správne-heslo')).toBe(true)
    expect(after.open(sealed)).toBe('heslo-ku-kontu')
  })

  it('zmena hesla nemení zapečatené hodnoty', async () => {
    const v = new MasterVault(path)
    await v.enable('prvé-heslo')
    const sealed = v.seal('tajné')
    await expect(v.change('zlé', 'druhé-heslo')).rejects.toMatchObject({ code: 'MASTER_WRONG' })
    await v.change('prvé-heslo', 'druhé-heslo')
    const after = new MasterVault(path)
    expect(await after.unlock('prvé-heslo')).toBe(false)
    expect(await after.unlock('druhé-heslo')).toBe(true)
    expect(after.open(sealed)).toBe('tajné')
  })

  it('po troch zlých pokusoch treba počkať', async () => {
    let now = 1_000_000
    await new MasterVault(path).enable('správne-heslo')
    const v = new MasterVault(path, () => now)
    for (let i = 0; i < 3; i++) expect(await v.unlock('zlé')).toBe(false)
    expect(v.waitSeconds()).toBe(5)
    await expect(v.unlock('správne-heslo')).rejects.toMatchObject({ code: 'MASTER_WAIT' })
    now += 5000
    expect(await v.unlock('správne-heslo')).toBe(true)
  })

  it('voľby zamykania a reset', async () => {
    const v = new MasterVault(path)
    await v.enable('správne-heslo')
    expect(v.setOptions({ idleMinutes: 15, lockWithSystem: true })).toEqual({ idleMinutes: 15, lockWithSystem: true })
    expect(v.setOptions({ idleMinutes: 7 as never }).idleMinutes).toBe(15)
    expect(new MasterVault(path).options.idleMinutes).toBe(15)
    v.reset()
    expect(existsSync(path)).toBe(false)
    expect(v.enabled).toBe(false)
  })
})
