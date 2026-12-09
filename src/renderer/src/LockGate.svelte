<script lang="ts">
  import { onMount, type Component } from 'svelte'
  import { t, i18n } from './i18n/index.svelte'
  import { lock, initLock } from './lib/lock.svelte'

  /**
   * Obal každého okna: so zapnutým hlavným heslom ukáže najprv zadanie hesla.
   * Obsah okna sa vytvorí až po prvom odomknutí; pri ďalšom zamknutí sa len skryje (rozpísaná správa ostane).
   */
  let { component, props = {} }: { component: Component<any>; props?: Record<string, unknown> } = $props()

  let loaded = $state(false)
  let everUnlocked = $state(false)
  let password = $state('')
  let busy = $state(false)
  let error = $state('')
  let wait = $state(0)
  let forgot = $state(false)
  let input = $state<HTMLInputElement | null>(null)

  const locked = $derived(!!lock.state?.locked)

  $effect(() => {
    if (loaded && !locked) everUnlocked = true
  })
  $effect(() => {
    if (locked) {
      password = ''
      queueMicrotask(() => input?.focus())
    }
  })

  onMount(() => {
    void initLock()
      .catch(() => null)
      .finally(() => (loaded = true))
  })

  let waitTimer: ReturnType<typeof setInterval> | null = null
  function startWait(s: number): void {
    wait = s
    if (waitTimer) clearInterval(waitTimer)
    if (s <= 0) return
    waitTimer = setInterval(() => {
      wait = Math.max(0, wait - 1)
      if (wait === 0 && waitTimer) clearInterval(waitTimer)
    }, 1000)
  }

  async function submit(e: Event): Promise<void> {
    e.preventDefault()
    if (!password || busy || wait > 0) return
    busy = true
    error = ''
    try {
      const r = await window.doar.unlock(password)
      if (!r.ok) {
        error = t('lock.wrong')
        password = ''
        startWait(r.waitSeconds)
        input?.focus()
      } else password = ''
    } finally {
      busy = false
    }
  }

  function reset(): void {
    window.doar.masterReset()
  }
</script>

{#if loaded && (everUnlocked || !locked)}
  {@const C = component}
  <div class="gate-content" style:display={locked ? 'none' : 'contents'} inert={locked}>
    <C {...props} />
  </div>
{/if}

{#if loaded && locked}
  <section class="lock" aria-labelledby="lock-title" dir={i18n.locale === 'he' ? 'rtl' : 'ltr'}>
    <form class="card" onsubmit={submit}>
      <div class="logo" aria-hidden="true">
        <svg viewBox="0 0 48 48" width="52" height="52">
          <rect x="10" y="21" width="28" height="21" rx="4" fill="var(--accent)" />
          <path d="M16 21v-6a8 8 0 0 1 16 0v6" fill="none" stroke="var(--accent)" stroke-width="4" stroke-linecap="round" />
          <circle cx="24" cy="31" r="3" fill="var(--accent-text)" />
        </svg>
      </div>
      {#if !forgot}
        <h1 id="lock-title">{t('lock.title')}</h1>
        <p class="lead">{t('lock.lead')}</p>
        <label class="field">
          <span class="sr">{t('lock.password')}</span>
          <input bind:this={input} type="password" autocomplete="current-password" placeholder={t('lock.password')} bind:value={password} disabled={busy} />
        </label>
        {#if error}<p class="error" role="alert">{error}</p>{/if}
        {#if wait > 0}<p class="hint">{t('lock.wait', { n: wait })}</p>{/if}
        <button class="btn btn-primary big" type="submit" disabled={busy || !password || wait > 0}>{t('lock.unlock')}</button>
        <button class="link" type="button" onclick={() => (forgot = true)}>{t('lock.forgot')}</button>
      {:else}
        <h1 id="lock-title">{t('lock.forgotTitle')}</h1>
        <p class="lead">{t('lock.forgotText')}</p>
        <ul class="list">
          <li>{t('lock.forgotKeeps')}</li>
          <li>{t('lock.forgotLoses')}</li>
        </ul>
        <div class="row">
          <button class="btn" type="button" onclick={() => (forgot = false)}>{t('lock.back')}</button>
          <button class="btn danger" type="button" onclick={reset}>{t('lock.resetConfirm')}</button>
        </div>
      {/if}
    </form>
  </section>
{/if}

<style>
  .lock {
    position: fixed;
    inset: 0;
    z-index: 10000;
    display: grid;
    place-items: center;
    padding: 2rem;
    background: var(--bg);
  }
  .card {
    width: min(420px, 100%);
    text-align: center;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 2rem 2rem 1.5rem;
    box-shadow: var(--shadow);
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
    align-items: stretch;
  }
  .logo {
    display: flex;
    justify-content: center;
  }
  h1 {
    margin: 0.25rem 0 0;
    font-size: 1.35rem;
    font-weight: 650;
  }
  .lead {
    margin: 0 0 0.5rem;
    color: var(--text-muted);
  }
  .field input {
    width: 100%;
    box-sizing: border-box;
    font-size: 1rem;
    padding: 0.5rem 0.6rem;
  }
  .big {
    padding: 0.55rem 1rem;
    font-size: 1rem;
  }
  .error {
    margin: 0;
    color: var(--danger);
  }
  .hint {
    margin: 0;
    color: var(--text-muted);
    font-size: 0.9em;
  }
  .link {
    background: none;
    border: none;
    color: var(--accent);
    cursor: pointer;
    font: inherit;
    font-size: 0.9em;
    padding: 0.25rem;
  }
  .link:hover {
    text-decoration: underline;
  }
  .list {
    text-align: start;
    margin: 0 0 0.5rem;
    padding-inline-start: 1.2rem;
    color: var(--text-muted);
  }
  .row {
    display: flex;
    gap: 0.5rem;
    justify-content: center;
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }
</style>
