<script lang="ts">
  import { onMount } from 'svelte'
  import type { AppSettings, PgpKeyInfo } from '../../../shared/ipc'
  import { LOCK_IDLE_CHOICES, MASTER_MIN_LENGTH } from '../../../shared/ipc'
  import { t, type MessageKey } from '../i18n/index.svelte'
  import { lock, refreshLock } from '../lib/lock.svelte'
  import { mail } from '../lib/mail.svelte'
  import { errorText, showToast } from '../lib/actions.svelte'
  import { fullDate } from '../lib/format'

  // ——— hlavné heslo ———
  let pw1 = $state('')
  let pw2 = $state('')
  let current = $state('')
  /** Súhlas: zabudnuté hlavné heslo sa nedá obnoviť. */
  let consent = $state(false)
  let mode = $state<'none' | 'change' | 'disable'>('none')
  let busy = $state(false)
  let masterMsg = $state<{ ok: boolean; text: string } | null>(null)

  const st = $derived(lock.state)

  function masterError(code: string | undefined): string {
    const key = `lock.error.${code ?? 'ERROR'}` as MessageKey
    return t(key) !== key ? t(key) : t('lock.error.ERROR')
  }

  function resetForm(): void {
    pw1 = pw2 = current = ''
  }

  async function enable(e: Event): Promise<void> {
    e.preventDefault()
    masterMsg = null
    if (pw1.length < MASTER_MIN_LENGTH) return void (masterMsg = { ok: false, text: masterError('MASTER_TOO_SHORT') })
    if (pw1 !== pw2) return void (masterMsg = { ok: false, text: t('lock.mismatch') })
    if (!consent) return
    busy = true
    const r = await window.doar.masterEnable(pw1)
    busy = false
    if (!r.ok) return void (masterMsg = { ok: false, text: masterError(r.error) })
    resetForm()
    consent = false
    masterMsg = { ok: true, text: t('lock.enabled') }
    await refreshLock()
  }

  async function change(e: Event): Promise<void> {
    e.preventDefault()
    masterMsg = null
    if (pw1.length < MASTER_MIN_LENGTH) return void (masterMsg = { ok: false, text: masterError('MASTER_TOO_SHORT') })
    if (pw1 !== pw2) return void (masterMsg = { ok: false, text: t('lock.mismatch') })
    busy = true
    const r = await window.doar.masterChange(current, pw1)
    busy = false
    if (!r.ok) return void (masterMsg = { ok: false, text: masterError(r.error) })
    resetForm()
    mode = 'none'
    masterMsg = { ok: true, text: t('lock.changed') }
  }

  async function disable(e: Event): Promise<void> {
    e.preventDefault()
    masterMsg = null
    busy = true
    const r = await window.doar.masterDisable(current)
    busy = false
    if (!r.ok) return void (masterMsg = { ok: false, text: masterError(r.error) })
    resetForm()
    mode = 'none'
    masterMsg = { ok: true, text: t('lock.disabled') }
    await refreshLock()
  }

  async function setOptions(o: { idleMinutes?: number; lockWithSystem?: boolean }): Promise<void> {
    lock.state = await window.doar.masterOptions(o)
  }

  // ——— OpenPGP ———
  let keys = $state<PgpKeyInfo[]>([])
  let app = $state<AppSettings | null>(null)
  let genAccount = $state<number | null>(null)
  let genBusy = $state(false)
  let importOpen = $state(false)
  let importText = $state('')
  let importPath = $state<string | null>(null)
  let passphrase = $state('')
  let needPass = $state(false)
  /** Záloha súkromného kľúča: odtlačok a heslo zálohy. */
  let backupFor = $state<string | null>(null)
  let backupPass = $state('')
  let backupPass2 = $state('')

  const own = $derived(keys.filter((k) => k.own))
  const others = $derived(keys.filter((k) => !k.own))
  const sendAccounts = $derived(mail.accounts.filter((a) => !a.localOnly))

  async function loadKeys(): Promise<void> {
    try {
      keys = await window.doar.invoke('pgp.keys')
    } catch {
      keys = []
    }
  }

  onMount(() => {
    void refreshLock()
    void loadKeys()
    void window.doar.invoke('settings.get').then((s) => (app = s))
    genAccount = sendAccounts[0]?.id ?? null
    return window.doar.on('pgp.changed', () => void loadKeys())
  })

  async function setApp(patch: Partial<AppSettings>): Promise<void> {
    app = await window.doar.invoke('settings.set', patch)
  }

  async function generate(): Promise<void> {
    const acc = mail.accounts.find((a) => a.id === genAccount)
    if (!acc) return
    genBusy = true
    try {
      await window.doar.invoke('pgp.generate', { name: acc.displayName, email: acc.email })
      showToast(t('pgp.generated', { email: acc.email }))
      await loadKeys()
    } catch (e) {
      showToast(errorText(e), { tone: 'error' })
    } finally {
      genBusy = false
    }
  }

  async function pickImportFile(): Promise<void> {
    const files = await window.doar.chooseAttachFiles()
    if (!files[0]) return
    importPath = files[0].path
    importText = ''
    await runImport()
  }

  async function runImport(): Promise<void> {
    try {
      const r = await window.doar.invoke('pgp.import', { ...(importPath ? { path: importPath } : { text: importText }), ...(needPass ? { passphrase } : {}) })
      if (r.needPassphrase) {
        needPass = true
        return
      }
      showToast(r.imported.length ? t('pgp.importedN', { n: r.imported.length }) : t('pgp.importNone'))
      importOpen = needPass = false
      importText = passphrase = ''
      importPath = null
      await loadKeys()
    } catch (e) {
      showToast(errorText(e), { tone: 'error' })
    }
  }

  async function copyPublic(k: PgpKeyInfo): Promise<void> {
    const { armored } = await window.doar.invoke('pgp.armored', { fingerprint: k.fingerprint })
    window.doar.copyText(armored)
    showToast(t('pgp.copied'))
  }

  async function savePublic(k: PgpKeyInfo): Promise<void> {
    const path = await window.doar.chooseSavePath(`${k.emails[0] ?? k.keyId}-public.asc`)
    if (!path) return
    try {
      await window.doar.invoke('pgp.export', { fingerprint: k.fingerprint, path })
      showToast(t('pgp.saved'))
    } catch (e) {
      showToast(errorText(e), { tone: 'error' })
    }
  }

  async function saveBackup(e: Event): Promise<void> {
    e.preventDefault()
    const k = keys.find((x) => x.fingerprint === backupFor)
    if (!k) return
    if (backupPass.length < 6) return showToast(t('errors.PGP_PASSPHRASE_SHORT'), { tone: 'error' })
    if (backupPass !== backupPass2) return showToast(t('lock.mismatch'), { tone: 'error' })
    const path = await window.doar.chooseSavePath(`${k.emails[0] ?? k.keyId}-secret.asc`)
    if (!path) return
    try {
      await window.doar.invoke('pgp.export', { fingerprint: k.fingerprint, path, secret: true, passphrase: backupPass })
      showToast(t('pgp.saved'))
      backupFor = null
      backupPass = backupPass2 = ''
    } catch (err) {
      showToast(errorText(err), { tone: 'error' })
    }
  }

  async function remove(k: PgpKeyInfo): Promise<void> {
    if (!confirm(k.own ? t('pgp.deleteOwnConfirm', { key: k.userIds[0] ?? k.keyId }) : t('pgp.deleteConfirm', { key: k.userIds[0] ?? k.keyId }))) return
    await window.doar.invoke('pgp.delete', { fingerprint: k.fingerprint })
    await loadKeys()
  }

  const fprGroups = (f: string): string => f.replace(/(.{4})/g, '$1 ').trim()
</script>

<fieldset class="field">
  <legend>{t('lock.section')}</legend>
  <p class="note">{t('lock.intro')}</p>
  {#if st && !st.enabled}
    {#if !st.secure}
      <p class="status bad">{t('lock.error.SECURE_STORAGE_UNAVAILABLE')}</p>
    {:else}
      <form class="stack" onsubmit={enable}>
        <input type="password" autocomplete="new-password" placeholder={t('lock.new')} bind:value={pw1} />
        <input type="password" autocomplete="new-password" placeholder={t('lock.repeat')} bind:value={pw2} />
        <div class="warn-box" role="note">
          <strong>⚠ {t('lock.warnTitle')}</strong>
          <p>{t('lock.forgetWarning')}</p>
          <label class="check">
            <input type="checkbox" bind:checked={consent} />
            <span>{t('lock.consent')}</span>
          </label>
        </div>
        <div class="inline"><button class="btn" type="submit" disabled={busy || !pw1 || !consent}>{t('lock.enable')}</button></div>
      </form>
    {/if}
  {:else if st}
    <p class="status ok">✓ {t('lock.isOn')}</p>
    <label class="stack">
      <span>{t('lock.idle')}</span>
      <select value={String(st.idleMinutes)} onchange={(e) => void setOptions({ idleMinutes: Number((e.currentTarget as HTMLSelectElement).value) })}>
        {#each LOCK_IDLE_CHOICES as m (m)}
          <option value={String(m)}>{m === 0 ? t('lock.idleNever') : t('lock.idleMinutes', { n: m })}</option>
        {/each}
      </select>
    </label>
    <label class="check">
      <input type="checkbox" checked={st.lockWithSystem} onchange={(e) => void setOptions({ lockWithSystem: (e.currentTarget as HTMLInputElement).checked })} />
      <span>{t('lock.withSystem')}</span>
    </label>
    <p class="note">{t('lock.runningNote')}</p>
    <div class="inline">
      <button class="btn" onclick={() => window.doar.lockNow()}>{t('lock.lockNow')}</button>
      <button class="btn" onclick={() => ((mode = mode === 'change' ? 'none' : 'change'), resetForm(), (masterMsg = null))}>{t('lock.change')}</button>
      <button class="btn danger" onclick={() => ((mode = mode === 'disable' ? 'none' : 'disable'), resetForm(), (masterMsg = null))}>{t('lock.disable')}</button>
    </div>
    {#if mode === 'change'}
      <form class="stack" onsubmit={change}>
        <input type="password" autocomplete="current-password" placeholder={t('lock.current')} bind:value={current} />
        <input type="password" autocomplete="new-password" placeholder={t('lock.new')} bind:value={pw1} />
        <input type="password" autocomplete="new-password" placeholder={t('lock.repeat')} bind:value={pw2} />
        <div class="inline"><button class="btn" type="submit" disabled={busy || !current || !pw1}>{t('lock.changeSave')}</button></div>
      </form>
    {:else if mode === 'disable'}
      <form class="stack" onsubmit={disable}>
        <input type="password" autocomplete="current-password" placeholder={t('lock.current')} bind:value={current} />
        <div class="inline"><button class="btn danger" type="submit" disabled={busy || !current}>{t('lock.disableConfirm')}</button></div>
      </form>
    {/if}
  {/if}
  {#if masterMsg}<p class="status" class:ok={masterMsg.ok} class:bad={!masterMsg.ok} role="status">{masterMsg.text}</p>{/if}
</fieldset>

<fieldset class="field">
  <legend>{t('pgp.section')}</legend>
  <p class="note">{t('pgp.intro')}</p>

  <h3>{t('pgp.ownKeys')}</h3>
  {#if own.length}
    <ul class="keys">
      {#each own as k (k.fingerprint)}
        {@render keyRow(k)}
      {/each}
    </ul>
  {:else}
    <p class="note">{t('pgp.noOwnKeys')}</p>
  {/if}
  {#if sendAccounts.length}
    <div class="inline">
      <select bind:value={genAccount}>
        {#each sendAccounts as a (a.id)}<option value={a.id}>{a.email}</option>{/each}
      </select>
      <button class="btn" disabled={genBusy || genAccount === null} onclick={() => void generate()}>{genBusy ? t('pgp.generating') : t('pgp.generate')}</button>
    </div>
  {/if}

  <h3>{t('pgp.otherKeys')}</h3>
  {#if others.length}
    <ul class="keys">
      {#each others as k (k.fingerprint)}
        {@render keyRow(k)}
      {/each}
    </ul>
  {:else}
    <p class="note">{t('pgp.noOtherKeys')}</p>
  {/if}

  <div class="inline">
    <button class="btn" onclick={() => void pickImportFile()}>{t('pgp.importFile')}</button>
    <button class="btn" onclick={() => ((importOpen = !importOpen), (importPath = null), (needPass = false))}>{t('pgp.importPaste')}</button>
  </div>
  {#if importOpen && !importPath}
    <div class="stack">
      <textarea rows="6" spellcheck="false" placeholder="-----BEGIN PGP PUBLIC KEY BLOCK-----" bind:value={importText}></textarea>
      <div class="inline"><button class="btn" disabled={!importText.trim()} onclick={() => void runImport()}>{t('pgp.importDo')}</button></div>
    </div>
  {/if}
  {#if needPass}
    <form class="stack" onsubmit={(e) => (e.preventDefault(), void runImport())}>
      <span>{t('pgp.passphraseNeeded')}</span>
      <div class="inline">
        <input type="password" autocomplete="off" bind:value={passphrase} />
        <button class="btn" type="submit" disabled={!passphrase}>{t('pgp.importDo')}</button>
      </div>
    </form>
  {/if}

  {#if app}
    <label class="check">
      <input type="checkbox" checked={app.pgpSignByDefault} onchange={(e) => void setApp({ pgpSignByDefault: (e.currentTarget as HTMLInputElement).checked })} />
      <span>{t('pgp.signByDefault')}</span>
    </label>
    <label class="check">
      <input type="checkbox" checked={app.pgpAttachKey} onchange={(e) => void setApp({ pgpAttachKey: (e.currentTarget as HTMLInputElement).checked })} />
      <span>{t('pgp.attachKey')}</span>
    </label>
  {/if}
</fieldset>

{#snippet keyRow(k: PgpKeyInfo)}
  <li class="key" class:dead={k.expired || k.revoked}>
    <div class="key-main">
      <strong>{k.userIds[0] ?? k.keyId}</strong>
      {#each k.userIds.slice(1) as u (u)}<span class="uid">{u}</span>{/each}
      <span class="meta" title={fprGroups(k.fingerprint)}>
        {fprGroups(k.fingerprint).slice(-19)} · {k.algorithm}{#if k.created} · {t('pgp.created', { date: fullDate(k.created) })}{/if}
        {#if k.revoked} · <b>{t('pgp.revoked')}</b>{:else if k.expired} · <b>{t('pgp.expired')}</b>{:else if k.expires} · {t('pgp.expires', { date: fullDate(k.expires) })}{/if}
      </span>
    </div>
    <div class="key-actions">
      <button class="link" onclick={() => void copyPublic(k)}>{t('pgp.copyPublic')}</button>
      <button class="link" onclick={() => void savePublic(k)}>{t('pgp.savePublic')}</button>
      {#if k.own}<button class="link" onclick={() => ((backupFor = backupFor === k.fingerprint ? null : k.fingerprint), (backupPass = backupPass2 = ''))}>{t('pgp.backup')}</button>{/if}
      <button class="link danger-link" onclick={() => void remove(k)}>{t('pgp.delete')}</button>
    </div>
    {#if backupFor === k.fingerprint}
      <form class="stack" onsubmit={saveBackup}>
        <small>{t('pgp.backupHint')}</small>
        <input type="password" autocomplete="new-password" placeholder={t('pgp.backupPass')} bind:value={backupPass} />
        <input type="password" autocomplete="new-password" placeholder={t('lock.repeat')} bind:value={backupPass2} />
        <div class="inline"><button class="btn" type="submit" disabled={!backupPass}>{t('pgp.backupSave')}</button></div>
      </form>
    {/if}
  </li>
{/snippet}

<style>
  .field {
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    margin: 0 0 1.2rem;
    border: 0;
    padding: 0;
  }
  legend {
    font-weight: 600;
    font-size: 0.9rem;
    padding: 0;
    margin-bottom: 0.25rem;
  }
  h3 {
    font-size: 0.85rem;
    font-weight: 600;
    margin: 0.6rem 0 0.1rem;
  }
  .check {
    display: flex;
    gap: 0.55rem;
    align-items: flex-start;
    margin-top: 0.3rem;
  }
  .stack {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    margin-top: 0.4rem;
    max-width: 26rem;
  }
  .stack > span {
    font-size: 0.9rem;
  }
  .inline {
    display: flex;
    gap: 0.4rem;
    flex-wrap: wrap;
    align-items: center;
    margin-top: 0.3rem;
  }
  .inline input {
    flex: 1;
    min-width: 0;
  }
  input[type='password'],
  select,
  textarea {
    padding: 0.4em 0.55em;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    color: var(--text);
    font: inherit;
  }
  textarea {
    font-family: Consolas, monospace;
    font-size: 0.8rem;
    max-width: 100%;
  }
  small,
  .note {
    font-size: 0.8rem;
    color: var(--text-muted);
  }
  .note {
    margin: 0.1rem 0 0;
  }
  .status {
    margin: 0.3rem 0 0;
    font-size: 0.85rem;
  }
  .status.ok {
    color: var(--ok);
  }
  .status.bad {
    color: var(--danger);
  }
  .keys {
    list-style: none;
    margin: 0;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }
  .key {
    padding: 0.45rem 0.6rem;
    border-top: 1px solid var(--border);
  }
  .key:first-child {
    border-top: 0;
  }
  .key.dead strong {
    text-decoration: line-through;
    color: var(--text-muted);
  }
  .key-main {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
    min-width: 0;
  }
  .uid,
  .meta {
    font-size: 0.78rem;
    color: var(--text-muted);
    overflow-wrap: anywhere;
  }
  .key-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.2rem 0.9rem;
    margin-top: 0.25rem;
  }
  .link {
    border: 0;
    background: none;
    padding: 0;
    color: var(--accent);
    cursor: pointer;
    font-size: 0.8rem;
  }
  .link:hover {
    text-decoration: underline;
  }
  .danger-link {
    color: var(--danger);
  }
  .warn-box {
    border: 1px solid color-mix(in srgb, var(--warning) 55%, transparent);
    border-inline-start: 4px solid var(--warning);
    background: color-mix(in srgb, var(--warning) 12%, var(--surface));
    border-radius: var(--radius-sm);
    padding: 0.55rem 0.7rem;
    font-size: 0.85rem;
  }
  .warn-box strong {
    color: var(--warning);
  }
  .warn-box p {
    margin: 0.25rem 0 0.1rem;
  }
</style>
