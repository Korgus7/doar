import { spawn, type ChildProcess } from 'node:child_process'
import type { BrowserWindow } from 'electron'

/**
 * Windows 11 zaobľuje rohy okien na 8 px. Doar chce hranatejší vzhľad (3 px vo vnútri), Windows však
 * dovolí len 8 px, 4 px alebo ostré rohy – použijeme 4 px (DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUNDSMALL).
 *
 * Electron na to pre okná s bežným rámom nemá voľbu a Doar nemá natívne moduly, preto jeden skrytý
 * PowerShell (spustený raz, pri prvom okne) dostáva na vstupe len čísla okien (HWND) a volá DwmSetWindowAttribute.
 * Na Windows 10 a starších sa nič nestane (atribút nepozná). Chyba nesmie ovplyvniť aplikáciu.
 */

const SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -Namespace Doar -Name Dwm -MemberDefinition '[DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(System.IntPtr hwnd, int attr, ref int value, int size);'
while (($line = [Console]::In.ReadLine()) -ne $null) {
  $v = 3
  [void][Doar.Dwm]::DwmSetWindowAttribute([System.IntPtr][long]$line, 33, [ref]$v, 4)
}
`

let helper: ChildProcess | null = null
let failed = false

function ensureHelper(): ChildProcess | null {
  if (helper || failed) return helper
  try {
    const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64')
    helper = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'ignore']
    })
    helper.on('error', () => {
      failed = true
      helper = null
    })
    helper.on('exit', () => (helper = null))
    helper.stdin?.on('error', () => {})
  } catch {
    failed = true
    helper = null
  }
  return helper
}

/** Malé zaoblenie rohov okna (len Windows 11). */
export function smallCorners(win: BrowserWindow): void {
  if (process.platform !== 'win32' || win.isDestroyed()) return
  const h = win.getNativeWindowHandle()
  const hwnd = h.length >= 8 ? h.readBigUInt64LE(0) : BigInt(h.readUInt32LE(0))
  ensureHelper()?.stdin?.write(`${hwnd}\n`)
}

/** Pri ukončení aplikácie. */
export function stopCorners(): void {
  helper?.stdin?.end()
  helper?.kill()
  helper = null
}
