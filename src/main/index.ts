import { app, BrowserWindow, clipboard, dialog, ipcMain, MessageChannelMain, nativeImage, nativeTheme, Notification, powerMonitor, session, shell, utilityProcess, type UtilityProcess } from 'electron'
import { deflateSync } from 'node:zlib'
import { basename, join, relative, isAbsolute } from 'node:path'
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { SecretStore } from './secrets'
import { MasterVault } from './master'
import { smallCorners, stopCorners } from './corners'
import { buildMenu, showAbout, showSupport, systemUiLocale, translate } from './menu'
import { loadWindowState, trackWindowState } from './window-state'
import { ensureShortcuts, recreateShortcuts } from './shortcuts'
import { Updater } from './updater'
import type { CoreToMain, LockState, MainToCore, UiLocale } from '../shared/ipc'
import { incompletePath, isComposeMode, isDangerousFile, isUiLocale, OPEN_ATTACHMENTS_DIR, type ComposeMode, type PickedFile } from '../shared/ipc'

const here = fileURLToPath(new URL('.', import.meta.url))
const DEV_URL = process.env['ELECTRON_RENDERER_URL']
/** Zobrazovaný názov aplikácie (okná, tlač, O aplikácii). */
const APP_NAME = 'Doar'
/** Ikona okna a panela úloh (zdroj: resources/icon.svg). */
const APP_ICON = join(app.getAppPath(), 'resources', 'icon.png')

// Samostatný dátový priečinok (testy, prenosná verzia).
// Dátový priečinok je vždy „Doar“ (nezávisle od zobrazovaného názvu „Doar“), aby sa pri premenovaní nestratili kontá ani pošta.
if (process.env['DOAR_DATA_DIR']) app.setPath('userData', process.env['DOAR_DATA_DIR'])
else app.setPath('userData', join(app.getPath('appData'), 'Doar'))

// Žiadna telemetria, žiadne zbytočné služby Chromia.
app.commandLine.appendSwitch('disable-features', 'SpareRendererForSitePerProcess')

let core: UtilityProcess | null = null
let mainWindow: BrowserWindow | null = null
let secrets: SecretStore
let vault: MasterVault
/** Doar je zamknutý hlavným heslom (rozhranie ukazuje len zadanie hesla). */
let locked = false
let coreReady = false
let uiLocale: UiLocale = 'sk'
/** Všetky okná aplikácie (hlavné + okná správ) a tie, ktorých stránka je načítaná. */
const appWindows = new Set<BrowserWindow>()
const loadedWindows = new Set<BrowserWindow>()
/** Okná správ, ktoré sa môžu zavrieť bez otázky (rozhranie potvrdilo). */
const allowClose = new WeakSet<BrowserWindow>()

/** Jadro sa nedá spustiť (napr. databáza z novšej verzie) – reštart by nepomohol. */
let coreFatal = false

/**
 * Jadro sa nespustilo: zrozumiteľná správa namiesto prázdnej úvodnej obrazovky. Pri databáze z novšej verzie
 * (bežal novší Doar) ponúkne stiahnutie aktuálnej verzie; dáta sa nemenia.
 */
function showCoreFatal(code: 'DB_TOO_NEW' | 'INIT_FAILED'): void {
  const tooNew = code === 'DB_TOO_NEW'
  const r = dialog.showMessageBoxSync({
    type: 'error',
    title: APP_NAME,
    message: translate(uiLocale, tooNew ? 'fatal.dbTooNew' : 'fatal.initFailed'),
    detail: translate(uiLocale, tooNew ? 'fatal.dbTooNewDetail' : 'fatal.initFailedDetail', { path: app.getPath('userData') }),
    buttons: tooNew ? [translate(uiLocale, 'fatal.download'), translate(uiLocale, 'fatal.close')] : [translate(uiLocale, 'fatal.close')],
    defaultId: 0,
    cancelId: tooNew ? 1 : 0,
    noLink: true
  })
  if (tooNew && r === 0) void shell.openExternal('https://github.com/Korgus7/doar/releases/latest')
  quitting = true
  app.quit()
}

function startCore(): UtilityProcess {
  const child = utilityProcess.fork(join(here, 'core.js'), [], { serviceName: 'Doar Core', stdio: 'inherit' })
  const init: MainToCore = { kind: 'init', dataDir: app.getPath('userData'), appVersion: app.getVersion() }
  child.postMessage(init)

  child.on('message', (msg: CoreToMain) => {
    if (msg.kind === 'ready') {
      coreReady = true
      for (const w of loadedWindows) connectWindow(w)
      return
    }
    if (msg.kind === 'newMail') {
      showNewMail(msg)
      return
    }
    if (msg.kind === 'fatal') {
      coreFatal = true
      showCoreFatal(msg.code)
      return
    }
    const reply = (r: Omit<Extract<MainToCore, { kind: 'secret.result' }>, 'kind'>): void =>
      child.postMessage({ kind: 'secret.result', ...r } satisfies MainToCore)
    // Šifrovanie systému beží asynchrónne – odpoveď jadru príde, keď je hotové.
    void (async () => {
      try {
        if (msg.kind === 'secret.get') reply({ id: msg.id, ok: true, value: await secrets.get(msg.key) })
        else if (msg.kind === 'secret.set') {
          await secrets.set(msg.key, msg.value)
          reply({ id: msg.id, ok: true })
        } else if (msg.kind === 'secret.delete') {
          secrets.delete(msg.key)
          reply({ id: msg.id, ok: true })
        } else if (msg.kind === 'secret.status') {
          reply({ id: msg.id, ok: true, value: (await secrets.status()).available ? 'secure' : 'insecure' })
        }
      } catch (e) {
        reply({ id: (msg as { id: number }).id, ok: false, error: e instanceof Error ? e.message : 'ERROR' })
      }
    })()
  })

  child.on('exit', (code) => {
    console.error(`[main] core skončil (kód ${code})`)
    core = null
    coreReady = false
    if (!quitting && !coreFatal) {
      // Jeden pokus o reštart, aby aplikácia nezostala bez jadra.
      setTimeout(() => {
        if (!quitting && !core) core = startCore()
      }, 1000)
    }
  })
  return child
}

/** Systémové oznámenie o novej pošte. Keď je Doar práve v popredí, neruší. Kliknutie otvorí správu. */
function showNewMail(m: Extract<CoreToMain, { kind: 'newMail' }>): void {
  if (!Notification.isSupported() || (mainWindow?.isFocused() && mainWindow.isVisible())) return
  const t = (k: Parameters<typeof translate>[1], p?: Record<string, string | number>): string => translate(uiLocale, k, p)
  const title = m.count > 1 ? t('notify.titleMany', { n: m.count, account: m.accountEmail }) : t('notify.title', { account: m.accountEmail })
  // Zamknutý Doar neprezradí odosielateľa ani predmet.
  const body = m.from !== null && !locked ? `${m.from}\n${m.subject || t('list.noSubject')}` : t('notify.hidden')
  const n = new Notification({ title, body, silent: false })
  n.on('click', () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
    mainWindow.webContents.send('menu-action', `open-message:${m.messageId}`)
  })
  n.show()
}

/** Malý červený krúžok (PNG) – odznak „neprečítané“ na ikone v paneli úloh Windows. */
function dotImage(): Electron.NativeImage {
  const size = 16
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0 // filter
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - 7.5, y - 7.5)
      const a = Math.max(0, Math.min(1, 7.5 - d)) // vyhladený okraj
      const o = y * (size * 4 + 1) + 1 + x * 4
      raw[o] = 0xb3
      raw[o + 1] = 0x26
      raw[o + 2] = 0x1e
      raw[o + 3] = Math.round(a * 255)
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf: Buffer): number => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bitová hĺbka
  ihdr[9] = 6 // RGBA
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
  return nativeImage.createFromBuffer(png)
}

let unreadDot: Electron.NativeImage | null = null
function setUnread(n: number): void {
  app.setBadgeCount(n) // macOS, Linux (Unity)
  if (process.platform === 'win32' && mainWindow) {
    unreadDot ??= dotImage()
    mainWindow.setOverlayIcon(n > 0 ? unreadDot : null, n > 0 ? translate(uiLocale, 'notify.unread', { n }) : '')
  }
}

/** Prepojí okno priamo s core cez MessagePort (main nič nepreposiela). */
function connectWindow(win: BrowserWindow): void {
  if (!core || !coreReady) return
  const { port1, port2 } = new MessageChannelMain()
  core.postMessage({ kind: 'port' }, [port1])
  win.webContents.postMessage('core-port', null, [port2])
}

function webPreferences(): Electron.WebPreferences {
  return {
    preload: join(here, '../preload/index.cjs'),
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true,
    spellcheck: true,
    additionalArguments: [`--doar-locale=${app.getLocale()}`]
  }
}

/** Spoločné pre všetky okná: evidencia, prepojenie s jadrom po načítaní stránky. */
function registerWindow(win: BrowserWindow, query: Record<string, string> = {}): void {
  appWindows.add(win)
  win.on('closed', () => {
    appWindows.delete(win)
    loadedWindows.delete(win)
  })
  win.webContents.on('did-start-loading', () => loadedWindows.delete(win))
  win.webContents.on('did-finish-load', () => {
    loadedWindows.add(win)
    connectWindow(win)
  })
  const qs = new URLSearchParams(query).toString()
  if (DEV_URL) void win.loadURL(qs ? `${DEV_URL}?${qs}` : DEV_URL)
  else void win.loadFile(join(here, '../renderer/index.html'), { query })
}

function createWindow(): BrowserWindow {
  const stateFile = join(app.getPath('userData'), 'window-state.json')
  const state = loadWindowState(stateFile)
  const win = new BrowserWindow({
    ...state.bounds,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: APP_NAME,
    icon: APP_ICON,
    backgroundColor: '#00000000',
    webPreferences: webPreferences()
  })
  // Klasické menu (Súbor, Úpravy…) sa nezobrazuje – všetko je v Nastaveniach. Klávesové skratky z neho fungujú ďalej.
  win.setMenuBarVisibility(false)
  win.once('ready-to-show', () => {
    if (state.maximized) win.maximize()
    win.show()
  })
  trackWindowState(win, stateFile)
  registerWindow(win)
  return win
}

/** Okno na písanie správy (samostatné, ako v Outlook Expresse). */
function createComposeWindow(mode: ComposeMode, messageId?: number, to?: string): BrowserWindow {
  const parent = mainWindow
  const b = parent?.getBounds()
  const win = new BrowserWindow({
    // Šírka tak, aby sa lišta editora (ako v Outlooku) zmestila do jedného riadku.
    width: 940,
    height: 680,
    minWidth: 520,
    minHeight: 400,
    ...(b ? { x: b.x + 60, y: b.y + 40 } : {}),
    show: false,
    title: APP_NAME,
    icon: APP_ICON,
    webPreferences: webPreferences()
  })
  win.setMenuBarVisibility(false)
  win.once('ready-to-show', () => win.show())
  // Zatvorenie okna s rozpísanou správou: najprv sa opýta rozhranie (neuložený text).
  win.on('close', (e) => {
    if (allowClose.has(win) || quitting) return
    e.preventDefault()
    win.webContents.send('close-request')
  })
  registerWindow(win, { compose: mode, ...(messageId ? { id: String(messageId) } : {}), ...(to ? { to } : {}) })
  return win
}

/** Správa v samostatnom okne (dvojklik v zozname, otvorený súbor .eml). Tá istá správa = to isté okno. */
const messageWindows = new Map<number, BrowserWindow>()
function createMessageWindow(id: number): BrowserWindow {
  const open = messageWindows.get(id)
  if (open && !open.isDestroyed()) {
    if (open.isMinimized()) open.restore()
    open.focus()
    return open
  }
  const b = mainWindow?.getBounds()
  const win = new BrowserWindow({
    width: 860,
    height: 720,
    minWidth: 480,
    minHeight: 360,
    ...(b ? { x: b.x + 80, y: b.y + 50 } : {}),
    show: false,
    title: APP_NAME,
    icon: APP_ICON,
    webPreferences: webPreferences()
  })
  win.setMenuBarVisibility(false)
  win.once('ready-to-show', () => win.show())
  messageWindows.set(id, win)
  win.once('closed', () => {
    if (messageWindows.get(id) === win) messageWindows.delete(id)
  })
  registerWindow(win, { view: 'message', id: String(id) })
  return win
}

/** Skryté okno bez skriptov a siete s pripraveným dokumentom (tlač, PDF). Vráti true, ak sa práca podarila. */
function documentWindow(owner: BrowserWindow, html: string, title: unknown, work: (w: BrowserWindow) => Promise<void>): Promise<boolean> {
  const file = join(tmpdir(), `doar-tlac-${randomUUID()}.html`)
  writeFileSync(file, html, { encoding: 'utf8', mode: 0o600 })
  const w = new BrowserWindow({
    show: false,
    parent: owner,
    title: typeof title === 'string' ? title.slice(0, 200) : APP_NAME,
    webPreferences: { javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true }
  })
  return new Promise<boolean>((resolve) => {
    const finish = (ok: boolean): void => {
      if (!w.isDestroyed()) w.close()
      rmSync(file, { force: true })
      resolve(ok)
    }
    w.webContents.once('did-finish-load', () => {
      work(w).then(
        () => finish(true),
        () => finish(false)
      )
    })
    w.webContents.once('did-fail-load', () => finish(false))
    void w.loadFile(file)
  })
}

function senderWindow(e: Electron.IpcMainEvent): BrowserWindow | null {
  const w = BrowserWindow.fromWebContents(e.sender)
  return w && appWindows.has(w) ? w : null
}

/** Bezpečnostné pravidlá pre všetok webový obsah v aplikácii. */
function hardenSecurity(): void {
  app.on('web-contents-created', (_e, contents) => {
    // Žiadne nové okná z obsahu; odkazy http/https/mailto otvoríme v systémovom prehliadači.
    contents.setWindowOpenHandler(({ url }) => {
      if (/^(https?|mailto):/i.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    contents.on('will-navigate', (e, url) => {
      if (DEV_URL && url.startsWith(DEV_URL)) return
      e.preventDefault()
    })
    contents.on('will-attach-webview', (e) => e.preventDefault())
  })

  const ses = session.defaultSession
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))
  ses.setPermissionCheckHandler(() => false)
  // Rozhranie nesmie samo ísť na internet (sledovacie obrázky a pod.).
  ses.webRequest.onBeforeRequest((details, cb) => {
    const u = details.url
    const allowed =
      u.startsWith('file:') ||
      u.startsWith('data:') ||
      u.startsWith('blob:') ||
      u.startsWith('devtools:') ||
      // Vstavaný prehliadač PDF (náhľad prílohy) a jeho vnútorné súbory (skripty, štýly) – súčasť Electronu, nie sieť.
      // Bez chrome://resources/ ostane okno náhľadu prázdne.
      u.startsWith('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/') ||
      u.startsWith('chrome://resources/') ||
      (DEV_URL !== undefined && (u.startsWith(DEV_URL) || u.startsWith(DEV_URL.replace(/^http/, 'ws'))))
    cb({ cancel: !allowed })
  })
}

/** Stav zámku pre rozhranie. */
async function lockState(): Promise<LockState> {
  const o = vault.options
  return {
    enabled: vault.enabled,
    locked,
    idleMinutes: o.idleMinutes,
    lockWithSystem: o.lockWithSystem,
    waitSeconds: vault.waitSeconds(),
    secure: (await secrets.status()).available
  }
}

function broadcastLock(): void {
  void lockState().then((s) => {
    for (const w of appWindows) if (!w.isDestroyed()) w.webContents.send('lock-state', s)
  })
}

/**
 * Zamknutie počas behu: rozhranie sa skryje za zadanie hesla, oznámenia sú bez obsahu.
 * Pošta sa ďalej sťahuje a odosiela (jadro už heslá kont pozná) – zámok chráni pred pohľadom do Doaru.
 */
function lockApp(): void {
  if (!vault.enabled || locked) return
  locked = true
  broadcastLock()
}

/** Kontrola nečinnosti (zamknúť po X minútach). */
function watchIdle(): void {
  setInterval(() => {
    const min = vault.options.idleMinutes
    if (!vault.enabled || locked || !min) return
    if (powerMonitor.getSystemIdleTime() >= min * 60) lockApp()
  }, 15_000).unref?.()
  const withSystem = (): void => {
    if (vault.options.lockWithSystem) lockApp()
  }
  powerMonitor.on('lock-screen', withSystem)
  powerMonitor.on('suspend', withSystem)
}

function registerLockIpc(): void {
  const fromApp = (e: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean => {
    const w = BrowserWindow.fromWebContents(e.sender)
    return !!w && appWindows.has(w)
  }
  const fail = (e: unknown): { ok: false; error: string } => ({ ok: false, error: (e as { code?: string })?.code ?? (e instanceof Error ? e.message : 'ERROR') })
  ipcMain.handle('lock-state', (e) => (fromApp(e) ? lockState() : null))
  ipcMain.handle('lock-unlock', async (e, pw: unknown) => {
    if (!fromApp(e) || typeof pw !== 'string') return { ok: false, waitSeconds: 0 }
    if (!locked) return { ok: true, waitSeconds: 0 }
    let ok = false
    try {
      ok = await vault.unlock(pw)
    } catch {
      ok = false
    }
    if (!ok) return { ok: false, waitSeconds: vault.waitSeconds() }
    locked = false
    // Zamknutý pri spustení: jadro (pošta, heslá) sa spustí až teraz.
    if (!core) core = startCore()
    broadcastLock()
    return { ok: true, waitSeconds: 0 }
  })
  ipcMain.on('lock-now', (e) => {
    if (fromApp(e)) lockApp()
  })
  ipcMain.handle('master-enable', async (e, pw: unknown) => {
    if (!fromApp(e) || locked || typeof pw !== 'string') return { ok: false, error: 'INVALID' }
    try {
      if (!(await secrets.status()).available) return { ok: false, error: 'SECURE_STORAGE_UNAVAILABLE' }
      if (!MasterVault.validPassword(pw)) return { ok: false, error: 'MASTER_TOO_SHORT' }
      await vault.enable(pw)
      try {
        await secrets.reseal(true)
      } catch (err) {
        // Tajomstvá sa nepodarilo zapečatiť – hlavné heslo sa nezapne (súbor tajomstiev sa nezmenil).
        vault.disable()
        throw err
      }
      broadcastLock()
      return { ok: true }
    } catch (err) {
      return fail(err)
    }
  })
  ipcMain.handle('master-change', async (e, cur: unknown, next: unknown) => {
    if (!fromApp(e) || locked || typeof cur !== 'string' || typeof next !== 'string') return { ok: false, error: 'INVALID' }
    try {
      await vault.change(cur, next)
      return { ok: true }
    } catch (err) {
      return fail(err)
    }
  })
  ipcMain.handle('master-disable', async (e, cur: unknown) => {
    if (!fromApp(e) || locked || typeof cur !== 'string') return { ok: false, error: 'INVALID' }
    try {
      if (!(await vault.check(cur))) return { ok: false, error: 'MASTER_WRONG' }
      await secrets.reseal(false)
      vault.disable()
      broadcastLock()
      return { ok: true }
    } catch (err) {
      return fail(err)
    }
  })
  ipcMain.handle('master-options', async (e, o: unknown) => {
    if (fromApp(e) && !locked && vault.enabled && o && typeof o === 'object') vault.setOptions(o as { idleMinutes?: number; lockWithSystem?: boolean } as never)
    const s = await lockState()
    broadcastLock()
    return s
  })
  // Zabudnuté heslo (potvrdené v rozhraní): zapečatené tajomstvá sú bez hesla nečitateľné – zmažú sa.
  // Pošta, kontá a nastavenia ostanú; heslá kont treba zadať znova. Doar sa reštartuje.
  ipcMain.on('master-reset', (e) => {
    if (!fromApp(e) || !vault.enabled || !locked) return
    void (async () => {
      try {
        await secrets.dropSealed()
      } finally {
        vault.reset()
        quitting = true
        app.relaunch()
        app.exit(0)
      }
    })()
  })
}

let quitting = false
let updater: Updater | null = null

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  void app.whenReady().then(() => {
    vault = new MasterVault(join(app.getPath('userData'), 'master.json'))
    locked = vault.enabled
    secrets = new SecretStore(join(app.getPath('userData'), 'secrets.json'), vault)
    registerLockIpc()
    watchIdle()
    hardenSecurity()
    // Rohy všetkých okien (aj O programe, náhľad PDF): 4 px namiesto 8 px Windows 11.
    app.on('browser-window-created', (_e, w) => smallCorners(w))
    uiLocale = systemUiLocale()
    buildMenu(uiLocale, () => mainWindow, DEV_URL !== undefined)
    // Windows: oznámenia sa zobrazia pod menom aplikácie (nie „electron.app.Electron“).
    if (process.platform === 'win32') app.setAppUserModelId('sk.doar.app')
    // Aktualizácie (GitHub Releases) – nič sa nestiahne bez súhlasu používateľa.
    updater = new Updater(() => [...appWindows])
    // Starý odkaz spustil staršiu verziu, hoci je nainštalovaná novšia → spustiť novšiu a skončiť
    // (ešte pred odkazmi, aby ich staršia verzia nepresmerovala na seba).
    const newer = updater.newerInstalled()
    if (newer) {
      app.relaunch({ execPath: newer, args: [] })
      app.exit(0)
      return
    }
    // Balík bez inštalátora: odkazy v ponuke Štart a na ploche si aplikácia vytvorí sama.
    // Verzia z Microsoft Store má odkaz v ponuke Štart od Windowsu – vlastné odkazy netreba.
    if (!process.windowsStore) ensureShortcuts(APP_NAME, 'sk.doar.app')
    ipcMain.handle('update-state', () => updater!.getState())
    ipcMain.on('update-cmd', (e, cmd: unknown) => {
      if (!mainWindow || e.sender !== mainWindow.webContents || !updater) return
      if (cmd === 'check') void updater.check(true)
      else if (cmd === 'download') void updater.download()
      else if (cmd === 'cancel') updater.cancel()
      else if (cmd === 'restart') updater.restart()
      else if (cmd === 'auto-on' || cmd === 'auto-off') updater.setAuto(cmd === 'auto-on')
      else if (cmd === 'open-page') updater.openPage()
    })
    updater.start()
    // Tlač správy: dokument pripraví rozhranie (prečistené HTML z jadra), vytlačí ho skryté okno bez skriptov a siete.
    ipcMain.on('print-html', (e, html: unknown, title: unknown) => {
      const owner = senderWindow(e)
      if (!owner || typeof html !== 'string' || html.length > 30_000_000) return
      void documentWindow(owner, html, title, (w) => new Promise<void>((resolve) => w.webContents.print({ printBackground: true }, () => resolve())))
    })
    // Uložiť ako PDF: rovnaký dokument ako pri tlači; súbor vyberá používateľ.
    ipcMain.handle('save-pdf', async (e, html: unknown, title: unknown) => {
      const owner = BrowserWindow.fromWebContents(e.sender)
      if (!owner || !appWindows.has(owner) || typeof html !== 'string' || html.length > 30_000_000) return false
      const name = ((typeof title === 'string' && title.trim() ? title.trim() : 'sprava').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120)) + '.pdf'
      const r = await dialog.showSaveDialog(owner, {
        defaultPath: join(app.getPath('documents'), name),
        filters: [{ name: 'PDF', extensions: ['pdf'] }],
        properties: ['showOverwriteConfirmation', 'createDirectory']
      })
      if (r.canceled || !r.filePath) return false
      const target = r.filePath
      return documentWindow(owner, html, title, async (w) => {
        const pdf = await w.webContents.printToPDF({ printBackground: true, pageSize: 'A4' })
        // Dočasný súbor .part – neúplné PDF sa nesmie tváriť ako hotové.
        const part = `${target}.part`
        writeFileSync(part, pdf)
        renameSync(part, target)
      })
    })
    ipcMain.on('open-message', (e, id: unknown) => {
      if (!senderWindow(e) || !Number.isInteger(id) || id === 0) return
      createMessageWindow(id as number)
    })
    ipcMain.on('unread-count', (e, n: unknown) => {
      if (!mainWindow || e.sender !== mainWindow.webContents || !Number.isInteger(n)) return
      setUnread(Math.max(0, Math.min(99_999, n as number)))
    })
    // Rozhranie oznamuje zvolený jazyk – menu sa prestaví. Prijímame len od nášho okna a len známe hodnoty.
    // Odkaz zo správy – len po kliknutí používateľa, len bezpečné schémy, len z našich okien.
    ipcMain.on('open-external', (e, url: unknown) => {
      if (!senderWindow(e) || typeof url !== 'string' || url.length > 4096) return
      try {
        const u = new URL(url)
        if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') void shell.openExternal(u.toString())
      } catch {
        /* neplatná adresa */
      }
    })
    ipcMain.on('ui-locale', (e, locale: unknown) => {
      if (!mainWindow || e.sender !== mainWindow.webContents) return
      if (isUiLocale(locale)) {
        uiLocale = locale
        buildMenu(locale, () => mainWindow, DEV_URL !== undefined)
        // Nové menu by sa vo Windows znova ukázalo – skryť ho vo všetkých oknách.
        for (const w of BrowserWindow.getAllWindows()) w.setMenuBarVisibility(false)
      }
    })
    // Vzhľad: nativeTheme prepne prefers-color-scheme vo všetkých oknách aj farbu titulku okna.
    ipcMain.on('ui-theme', (e, theme: unknown) => {
      if (!senderWindow(e)) return
      if (theme === 'system' || theme === 'light' || theme === 'dark') nativeTheme.themeSource = theme
    })
    ipcMain.on('show-about', (e) => {
      if (mainWindow && e.sender === mainWindow.webContents) showAbout(mainWindow)
    })
    ipcMain.on('show-support', (e) => {
      if (mainWindow && e.sender === mainWindow.webContents) showSupport(mainWindow)
    })
    ipcMain.on('open-compose', (e, mode: unknown, messageId: unknown, to: unknown) => {
      if (!senderWindow(e)) return
      const m = isComposeMode(mode) ? mode : 'new'
      // Adresát z adresára (aj celá skupina) – len text do poľa Komu (overí ho okno správy ako hocičo napísané).
      const recipient = m === 'new' && typeof to === 'string' && to.length <= 50_000 && !/[\r\n]/.test(to) ? to : undefined
      createComposeWindow(m, Number.isInteger(messageId) ? (messageId as number) : undefined, recipient)
    })
    // Záloha: súbor vyberá používateľ v natívnom dialógu; jadro smie zapisovať len do takto zvolenej cesty.
    const exportPaths = new Set<string>()
    ipcMain.handle('choose-export-file', async (e, name: unknown) => {
      const w = BrowserWindow.fromWebContents(e.sender)
      if (!w || w !== mainWindow) return null
      const safe = (typeof name === 'string' && name ? name : 'Doar.mbox').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 150)
      const r = await dialog.showSaveDialog(w, {
        defaultPath: join(app.getPath('documents'), safe),
        filters: [{ name: 'mbox', extensions: ['mbox'] }],
        properties: ['showOverwriteConfirmation', 'createDirectory']
      })
      if (r.canceled || !r.filePath) return null
      const path = /\.mbox$/i.test(r.filePath) ? r.filePath : `${r.filePath}.mbox`
      exportPaths.add(path)
      core?.postMessage({ kind: 'export.allow', path } satisfies MainToCore)
      return path
    })
    // Prílohy: cesty k súborom pochádzajú len z natívnych dialógov alebo z pretiahnutých súborov.
    const allow = (path: string, mode: 'read' | 'write' | 'dir' | 'tree'): void => core?.postMessage({ kind: 'files.allow', path, mode } satisfies MainToCore)
    const picked = (path: string): PickedFile | null => {
      try {
        const st = statSync(path)
        return st.isFile() ? { path, name: basename(path), size: st.size } : null
      } catch {
        return null
      }
    }
    const windowOf = (e: Electron.IpcMainInvokeEvent): BrowserWindow | null => {
      const w = BrowserWindow.fromWebContents(e.sender)
      return w && appWindows.has(w) ? w : null
    }
    // Obnova zo zálohy: súbor vyberá používateľ; jadro ho smie len čítať.
    ipcMain.handle('choose-import-file', async (e) => {
      const w = BrowserWindow.fromWebContents(e.sender)
      if (!w || w !== mainWindow) return null
      const r = await dialog.showOpenDialog(w, {
        defaultPath: app.getPath('documents'),
        filters: [
          { name: translate(uiLocale, 'restore.fileTypes'), extensions: ['mbox', 'mbx', 'pst', 'ost', 'dbx', 'eml'] },
          { name: '*', extensions: ['*'] }
        ],
        properties: ['openFile']
      })
      const path = r.canceled ? null : (r.filePaths[0] ?? null)
      if (!path || !picked(path)) return null
      allow(path, 'read')
      return path
    })
    // Import z Outlook Expressu a Windows Mail: priečinok s poštou; jadro ho smie len čítať.
    ipcMain.handle('choose-import-folder', async (e) => {
      const w = BrowserWindow.fromWebContents(e.sender)
      if (!w || w !== mainWindow) return null
      const r = await dialog.showOpenDialog(w, { defaultPath: app.getPath('documents'), properties: ['openDirectory'] })
      const path = r.canceled ? null : (r.filePaths[0] ?? null)
      if (!path) return null
      try {
        if (!statSync(path).isDirectory()) return null
      } catch {
        return null
      }
      allow(path, 'tree')
      return path
    })
    // Odkazy na ploche a v ponuke Štart znova (Nastavenia → Všeobecné).
    ipcMain.handle('recreate-shortcuts', (e) => {
      if (!windowOf(e) || process.windowsStore) return false
      return recreateShortcuts(APP_NAME, 'sk.doar.app')
    })
    // Schránka: len text (napr. meno a adresa z adresára), len z okien aplikácie.
    ipcMain.on('copy-text', (e, text: unknown) => {
      if (!senderWindow(e) || typeof text !== 'string' || text.length > 100_000) return
      clipboard.writeText(text)
    })
    // Adresár: súbory s kontaktmi (vCard, CSV) vyberá používateľ; jadro ich smie len čítať.
    ipcMain.handle('choose-contacts-files', async (e) => {
      const w = BrowserWindow.fromWebContents(e.sender)
      if (!w || w !== mainWindow) return []
      const r = await dialog.showOpenDialog(w, {
        defaultPath: app.getPath('documents'),
        filters: [
          { name: translate(uiLocale, 'contacts.fileTypes'), extensions: ['vcf', 'vcard', 'csv', 'txt'] },
          { name: '*', extensions: ['*'] }
        ],
        properties: ['openFile', 'multiSelections']
      })
      if (r.canceled) return []
      const out = r.filePaths.filter((p) => picked(p)).slice(0, 50)
      for (const p of out) allow(p, 'read')
      return out
    })
    /** Súbory, ktoré používateľ priložil (dialóg alebo pretiahnutie) – len tie smie okno čítať na zmenšenie obrázka. */
    const attached = new Set<string>()
    const attachedKey = (p: string): string => p.toLowerCase()
    ipcMain.handle('choose-attach-files', async (e) => {
      const w = windowOf(e)
      if (!w) return []
      const r = await dialog.showOpenDialog(w, { properties: ['openFile', 'multiSelections'] })
      if (r.canceled) return []
      const out = r.filePaths.map(picked).filter((f): f is PickedFile => f !== null)
      for (const f of out) {
        allow(f.path, 'read')
        attached.add(attachedKey(f.path))
      }
      return out
    })
    // Zmenšenie obrázkov v prílohách (ako v Outlooku): okno dostane obsah priloženého obrázka, zmenší ho
    // (otočenie podľa EXIF rieši prehliadač) a vráti ho – uloží sa do dočasného priečinka ako nová príloha.
    const RESIZED_DIR = join(app.getPath('temp'), 'doar-resized')
    rmSync(RESIZED_DIR, { recursive: true, force: true })
    ipcMain.handle('read-image-file', (e, path: unknown) => {
      if (!windowOf(e) || typeof path !== 'string' || !attached.has(attachedKey(path)) || !/\.(jpe?g|png|webp|bmp)$/i.test(path)) return null
      try {
        if (statSync(path).size > 60 * 1024 * 1024) return null
        return new Uint8Array(readFileSync(path))
      } catch {
        return null
      }
    })
    ipcMain.handle('save-resized-image', (e, name: unknown, bytes: unknown) => {
      if (!windowOf(e) || typeof name !== 'string' || !(bytes instanceof Uint8Array) || bytes.length === 0 || bytes.length > 40 * 1024 * 1024) return null
      const safe = `${name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\.[^.]*$/, '').slice(0, 150) || 'obrazok'}.jpg`
      try {
        const dir = join(RESIZED_DIR, randomUUID())
        mkdirSync(dir, { recursive: true })
        const path = join(dir, safe)
        writeFileSync(path, bytes)
        allow(path, 'read')
        attached.add(attachedKey(path))
        return picked(path)
      } catch {
        return null
      }
    })
    ipcMain.handle('dropped-files', (e, paths: unknown) => {
      if (!windowOf(e) || !Array.isArray(paths)) return []
      const out = paths
        .filter((p): p is string => typeof p === 'string' && p.length > 0 && p.length < 4096 && isAbsolute(p))
        .slice(0, 100)
        .map(picked)
        .filter((f): f is PickedFile => f !== null)
      for (const f of out) {
        allow(f.path, 'read')
        attached.add(attachedKey(f.path))
      }
      return out
    })
    ipcMain.handle('choose-save-path', async (e, name: unknown) => {
      const w = windowOf(e)
      if (!w) return null
      const safe = (typeof name === 'string' && name ? name : 'priloha').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 200)
      const r = await dialog.showSaveDialog(w, { defaultPath: join(app.getPath('downloads'), safe), properties: ['showOverwriteConfirmation', 'createDirectory'] })
      if (r.canceled || !r.filePath) return null
      allow(r.filePath, 'write')
      return r.filePath
    })
    ipcMain.handle('choose-folder', async (e) => {
      const w = windowOf(e)
      if (!w) return null
      const r = await dialog.showOpenDialog(w, { defaultPath: app.getPath('downloads'), properties: ['openDirectory', 'createDirectory'] })
      if (r.canceled || !r.filePaths[0]) return null
      allow(r.filePaths[0], 'dir')
      return r.filePaths[0]
    })
    // Otvorenie prílohy: len dočasná kópia pripravená jadrom a nikdy nie spustiteľný súbor.
    ipcMain.handle('open-attachment-file', async (e, path: unknown) => {
      if (!windowOf(e) || typeof path !== 'string') return false
      const base = join(app.getPath('userData'), OPEN_ATTACHMENTS_DIR)
      const rel = relative(base, path)
      if (!rel || rel.startsWith('..') || isAbsolute(rel) || isDangerousFile(path) || !picked(path)) return false
      return (await shell.openPath(path)) === ''
    })
    // Potiahnutie prílohy z Doaru (na plochu, do priečinka): len dočasná kópia pripravená jadrom, nie spustiteľný súbor.
    ipcMain.on('drag-attachment-file', (e, path: unknown) => {
      if (!senderWindow(e) || typeof path !== 'string') return
      const base = join(app.getPath('userData'), OPEN_ATTACHMENTS_DIR)
      const rel = relative(base, path)
      if (!rel || rel.startsWith('..') || isAbsolute(rel) || isDangerousFile(path) || !picked(path)) return
      e.sender.startDrag({ file: path, icon: nativeImage.createFromPath(APP_ICON).resize({ width: 32, height: 32 }) })
    })
    // Náhľad PDF prílohy: vstavaný prehliadač PDF v samostatnom okne – len dočasná kópia pripravená jadrom.
    ipcMain.handle('preview-pdf', async (e, path: unknown, title: unknown) => {
      if (!windowOf(e) || typeof path !== 'string' || !/\.pdf$/i.test(path)) return false
      const base = join(app.getPath('userData'), OPEN_ATTACHMENTS_DIR)
      const rel = relative(base, path)
      if (!rel || rel.startsWith('..') || isAbsolute(rel) || !picked(path)) return false
      const b = mainWindow?.getBounds()
      const w = new BrowserWindow({
        width: 900,
        height: 1000,
        ...(b ? { x: b.x + 100, y: b.y + 30 } : {}),
        title: typeof title === 'string' && title ? title.slice(0, 200) : APP_NAME,
        icon: APP_ICON,
        // Bez preloadu a Node.js; plugins = vstavaný prehliadač PDF v Chromiu.
        webPreferences: { plugins: true, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true }
      })
      w.setMenuBarVisibility(false)
      await w.loadFile(path)
      return true
    })
    // Jeden koncept = jedno okno. Druhé okno s tým istým konceptom sa zavrie a ukáže sa to prvé.
    const draftWindows = new Map<number, BrowserWindow>()
    ipcMain.handle('claim-draft', (e, draftId: unknown) => {
      const w = windowOf(e)
      if (!w || !Number.isInteger(draftId)) return true
      const owner = draftWindows.get(draftId as number)
      if (owner && owner !== w && !owner.isDestroyed()) {
        if (owner.isMinimized()) owner.restore()
        owner.focus()
        return false
      }
      draftWindows.set(draftId as number, w)
      w.once('closed', () => {
        if (draftWindows.get(draftId as number) === w) draftWindows.delete(draftId as number)
      })
      return true
    })
    ipcMain.on('show-in-folder', (e, path: unknown) => {
      if (!senderWindow(e) || typeof path !== 'string') return
      if ([...exportPaths].some((p) => p === path || incompletePath(p) === path)) shell.showItemInFolder(path)
    })
    ipcMain.on('close-window', (e) => {
      const w = senderWindow(e)
      if (!w) return
      allowClose.add(w)
      w.close()
    })
    // So zapnutým hlavným heslom sa jadro spustí až po odomknutí (heslá kont sú dovtedy nečitateľné).
    if (!locked) core = startCore()
    // Po prebudení počítača sa netreba spoliehať na odklad opakovania – pripojiť sa hneď.
    const reconnect = (): void => core?.postMessage({ kind: 'reconnect' } satisfies MainToCore)
    powerMonitor.on('resume', reconnect)
    powerMonitor.on('unlock-screen', reconnect)
    mainWindow = createWindow()
    mainWindow.on('closed', () => (mainWindow = null))
  })

  // Pri ukončení aplikácie sa okná správ zavrú bez otázky (quitting).

  app.on('before-quit', () => {
    quitting = true
    updater?.stop()
    stopCorners()
    core?.kill()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow()
  })
}
