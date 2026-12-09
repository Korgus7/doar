import { test, expect } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MasterVault } from '../../src/main/master'
import { launchApp } from './helpers'

/**
 * Hlavné heslo: Doar zamknutý pri spustení, zlé heslo, odomknutie, ručné zamknutie.
 * (Zapnutie z Nastavení potrebuje šifrované úložisko systému – na Linuxe bez kľúčenky nie je; súbor
 * hlavného hesla preto pripravíme vopred.)
 */
test('hlavné heslo: zámok pri spustení, zlé heslo, odomknutie a ručné zamknutie', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'doar-e2e-lock-'))
  await new MasterVault(join(dataDir, 'master.json')).enable('tajne-heslo-1')
  const { app } = await launchApp({ DOAR_DATA_DIR: dataDir, LANG: 'sk_SK.UTF-8' })
  try {
    const win = await app.firstWindow()
    await expect(win.getByRole('heading', { name: 'Doar je zamknutý' })).toBeVisible()
    // Kým nie je odomknutý, rozhranie pošty sa ani nevytvorí.
    await expect(win.getByRole('button', { name: 'Pridať konto' })).toHaveCount(0)

    const pw = win.getByPlaceholder('Hlavné heslo')
    await pw.fill('zle-heslo')
    await win.getByRole('button', { name: 'Odomknúť' }).click()
    await expect(win.getByText('Nesprávne heslo.')).toBeVisible()

    await pw.fill('tajne-heslo-1')
    await win.getByRole('button', { name: 'Odomknúť' }).click()
    await expect(win.getByRole('button', { name: 'Pridať konto' })).toBeVisible({ timeout: 20_000 })

    // Karta Zabezpečenie: hlavné heslo je zapnuté, sekcia OpenPGP je k dispozícii.
    // Bez konta nie je horná lišta – Nastavenia cez aplikačné menu.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.send('menu-action', 'settings'))
    const dlg = win.getByRole('dialog', { name: 'Nastavenia' })
    await dlg.getByRole('tab', { name: 'Zabezpečenie' }).click()
    await expect(dlg.getByText('Hlavné heslo je zapnuté.')).toBeVisible()
    await expect(dlg.getByText('Šifrovanie OpenPGP')).toBeVisible()
    await win.screenshot({ path: 'test-results/lock-security-tab.png' })
    await dlg.getByRole('button', { name: 'Zamknúť', exact: true }).click()
    await expect(win.getByRole('heading', { name: 'Doar je zamknutý' })).toBeVisible()
    await win.screenshot({ path: 'test-results/lock-screen.png' })

    // Zabudnuté heslo – obrazovka s vysvetlením (reset sa tu nespúšťa, reštartoval by aplikáciu).
    await win.getByRole('button', { name: 'Zabudli ste heslo?' }).click()
    await expect(win.getByRole('heading', { name: 'Zabudnuté hlavné heslo' })).toBeVisible()
    await win.getByRole('button', { name: 'Späť' }).click()
    await win.getByPlaceholder('Hlavné heslo').fill('tajne-heslo-1')
    await win.keyboard.press('Enter')
    await expect(win.getByRole('button', { name: 'Pridať konto' })).toBeVisible()
  } finally {
    await app.close()
  }
})

test('bez hlavného hesla sa Doar otvorí rovno', async () => {
  const { app } = await launchApp({ LANG: 'sk_SK.UTF-8' })
  try {
    const win = await app.firstWindow()
    await expect(win.getByRole('button', { name: 'Pridať konto' })).toBeVisible({ timeout: 20_000 })
    await expect(win.getByRole('heading', { name: 'Doar je zamknutý' })).toHaveCount(0)
  } finally {
    await app.close()
  }
})
