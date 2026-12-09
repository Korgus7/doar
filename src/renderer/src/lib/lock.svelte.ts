import type { LockState } from '../../../shared/ipc'

/** Stav hlavného hesla a zámku (zdieľaný všetkými časťami okna). */
export const lock = $state<{ state: LockState | null }>({ state: null })

let started = false

/** Načíta stav a sleduje zmeny (zamknutie z iného okna, po nečinnosti…). */
export function initLock(): Promise<LockState> {
  if (!started) {
    started = true
    window.doar.onLockState((s) => (lock.state = s))
  }
  return window.doar.lockState().then((s) => (lock.state = s))
}

export function refreshLock(): Promise<LockState> {
  return window.doar.lockState().then((s) => (lock.state = s))
}
