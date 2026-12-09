<script lang="ts">
  import type { MessageView } from '../../../shared/ipc'
  import { t } from '../i18n/index.svelte'
  import { errorText, showToast } from '../lib/actions.svelte'
  import { isKeyAttachment } from '../lib/pgp'

  /** Stav OpenPGP správy (zašifrovaná, podpis) a import kľúča z prílohy. */
  let { view, onChanged }: { view: MessageView; onChanged?: () => void } = $props()

  const pgp = $derived(view.pgp ?? null)
  const sig = $derived(pgp?.signature ?? null)
  const keyAtts = $derived(view.attachments.filter((a) => isKeyAttachment(a.filename, a.contentType)))
  let busy = $state(false)

  async function importKeys(): Promise<void> {
    busy = true
    try {
      let n = 0
      for (const a of keyAtts) n += (await window.doar.invoke('pgp.importAttachment', { messageId: view.id, index: a.index })).imported.length
      showToast(n ? t('pgp.importedN', { n }) : t('pgp.importNone'))
      if (n) onChanged?.()
    } catch (e) {
      showToast(errorText(e), { tone: 'error' })
    } finally {
      busy = false
    }
  }
</script>

{#if pgp || keyAtts.length}
  <div class="pgp" role="note">
    {#if pgp?.encrypted}
      {#if pgp.decrypted}
        <span class="item ok">🔒 {t('pgp.encrypted')}</span>
      {:else}
        <span class="item bad">🔒 {pgp.error === 'NO_KEY' ? t('pgp.noKey') : t('pgp.decryptFailed')}</span>
      {/if}
    {/if}
    {#if sig}
      {#if sig.state === 'valid' && !sig.senderMismatch}
        <span class="item ok">✓ {t('pgp.signedBy', { signer: sig.signer ?? sig.keyId })}</span>
      {:else if sig.state === 'valid'}
        <span class="item warn">⚠ {t('pgp.signedOther', { signer: sig.signer ?? sig.keyId })}</span>
      {:else if sig.state === 'invalid'}
        <span class="item bad">⚠ {t('pgp.signatureBad')}</span>
      {:else}
        <span class="item warn">{t('pgp.signatureUnknown', { keyId: sig.keyId })}</span>
      {/if}
    {/if}
    {#if keyAtts.length}
      <button class="btn small" disabled={busy} onclick={() => void importKeys()}>{t('pgp.importFromMessage')}</button>
    {/if}
  </div>
{/if}

<style>
  .pgp {
    display: flex;
    flex-wrap: wrap;
    gap: 0.3rem 0.8rem;
    align-items: center;
    margin-top: 0.45rem;
    padding: 0.18rem 0.25rem 0.18rem 0.55rem;
    border: 1px solid var(--border);
    border-inline-start: 3px solid var(--accent);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    font-size: 0.8rem;
  }
  .ok {
    color: var(--ok);
  }
  .warn {
    color: var(--warning);
  }
  .bad {
    color: var(--danger);
    font-weight: 600;
  }
  .btn.small {
    padding: 0.08em 0.55em;
    font-size: 0.78rem;
    margin-inline-start: auto;
  }
</style>
