<script lang="ts">
  import { t } from '../i18n/index.svelte'

  /**
   * Výber farby s priehľadnosťou: v riadku len malá ikona (aktuálna farba), po kliknutí sa objaví
   * panel – pripravené farby, vlastná farba (systémový výber), kód farby a posuvník priehľadnosti.
   * Hodnota je #rrggbb (nepriehľadná) alebo #rrggbbaa.
   */
  let { value = $bindable(), presets = [], label }: { value: string; presets?: readonly string[]; label: string } = $props()

  let open = $state(false)
  let root: HTMLElement | undefined = $state()

  const rgb = $derived(/^#[0-9a-f]{6}/i.test(value) ? value.slice(0, 7).toLowerCase() : '#000000')
  const alpha = $derived(/^#[0-9a-f]{8}$/i.test(value) ? parseInt(value.slice(7, 9), 16) : 255)
  /** Priehľadnosť v percentách (0 = plná farba). */
  const transparency = $derived(Math.round((1 - alpha / 255) * 100))

  function compose(hex: string, a: number): string {
    const aa = Math.max(0, Math.min(255, Math.round(a)))
    return aa >= 255 ? hex.toLowerCase() : `${hex.toLowerCase()}${aa.toString(16).padStart(2, '0')}`
  }
  function setRgb(hex: string): void {
    if (/^#[0-9a-f]{6}$/i.test(hex)) value = compose(hex, alpha)
  }
  function setTransparency(pct: number): void {
    value = compose(rgb, 255 * (1 - pct / 100))
  }
  function onHex(e: Event): void {
    const v = (e.currentTarget as HTMLInputElement).value.trim()
    const hex = v.startsWith('#') ? v : `#${v}`
    if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex)) value = hex.toLowerCase()
  }

  function onDocPointer(e: PointerEvent): void {
    if (open && root && !root.contains(e.target as Node)) open = false
  }
  function onKey(e: KeyboardEvent): void {
    if (open && e.key === 'Escape') {
      e.stopPropagation()
      open = false
    }
  }
</script>

<svelte:document onpointerdown={onDocPointer} />

<span class="picker" bind:this={root} onkeydown={onKey} role="presentation">
  <button type="button" class="chip" title={label} aria-label={label} aria-haspopup="dialog" aria-expanded={open} onclick={() => (open = !open)}>
    <span class="fill" style:background={value}></span>
  </button>
  {#if open}
    <div class="pop" role="dialog" aria-label={label}>
      {#if presets.length}
        <div class="presets">
          {#each presets as c (c)}
            <button type="button" class="preset" class:on={rgb === c.toLowerCase()} style:background={c} title={c.toUpperCase()} aria-label={c.toUpperCase()} onclick={() => setRgb(c)}></button>
          {/each}
        </div>
      {/if}
      <div class="line">
        <label class="native" title={t('color.custom')}>
          <input type="color" value={rgb} aria-label={t('color.custom')} oninput={(e) => setRgb((e.currentTarget as HTMLInputElement).value)} />
          <span>{t('color.custom')}</span>
        </label>
        <input class="hex" value={value.toUpperCase()} maxlength="9" spellcheck="false" aria-label={t('color.hex')} title={t('color.hex')} onchange={onHex} />
      </div>
      <label class="alpha">
        <span>{t('color.transparency', { n: transparency })}</span>
        <input
          type="range"
          min="0"
          max="100"
          step="1"
          value={transparency}
          style:--rgb={rgb}
          oninput={(e) => setTransparency(Number((e.currentTarget as HTMLInputElement).value))}
        />
      </label>
    </div>
  {/if}
</span>

<style>
  .picker {
    position: relative;
    display: inline-flex;
  }
  /* šachovnica pod farbou – aby bolo vidieť priehľadnosť */
  .chip,
  .preset {
    background-image: linear-gradient(45deg, #ccc 25%, transparent 25%), linear-gradient(-45deg, #ccc 25%, transparent 25%),
      linear-gradient(45deg, transparent 75%, #ccc 75%), linear-gradient(-45deg, transparent 75%, #ccc 75%);
    background-size: 8px 8px;
    background-position:
      0 0,
      0 4px,
      4px -4px,
      -4px 0;
    background-color: #fff;
  }
  .chip {
    width: 2.1rem;
    height: 1.6rem;
    padding: 2px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    cursor: pointer;
  }
  .chip:hover {
    border-color: var(--accent);
  }
  .fill {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: 2px;
  }
  .pop {
    position: absolute;
    inset-block-start: calc(100% + 4px);
    inset-inline-start: 0;
    z-index: 30;
    width: 17.5rem;
    padding: 0.6rem;
    display: grid;
    gap: 0.55rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
    box-shadow: var(--shadow);
  }
  .presets {
    display: grid;
    grid-template-columns: repeat(9, 1fr);
    gap: 4px;
  }
  .preset {
    aspect-ratio: 1;
    padding: 0;
    border: 1px solid rgb(0 0 0 / 15%);
    border-radius: 2px;
    cursor: pointer;
  }
  .preset.on {
    outline: 2px solid var(--text);
    outline-offset: 1px;
  }
  .line {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .native {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    flex: 1;
    font-size: 0.85rem;
    cursor: pointer;
  }
  .native input {
    width: 1.8rem;
    height: 1.5rem;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: none;
    cursor: pointer;
  }
  .hex {
    width: 6.2rem;
    font-family: Consolas, 'Cascadia Mono', monospace;
    font-size: 0.82rem;
  }
  .alpha {
    display: grid;
    gap: 0.25rem;
    font-size: 0.85rem;
  }
  .alpha input {
    width: 100%;
    accent-color: var(--accent);
  }
</style>
