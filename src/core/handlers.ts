import type { Db } from './store/db'
import type { BlobStore } from './store/blobs'
import type { MailStore } from './store/mailstore'
import type { CoreEvents, CoreRequests, EventChannel, MessageMark, RequestChannel } from '../shared/ipc'
import type { Secrets } from './secrets'
import type { DiscoveryNet } from './providers/net'
import type { SyncManager } from './sync/manager'
import type { ExportManager } from './export/manager'
import type { ImportManager } from './import/manager'
import type { ArchiveManager } from './archive/archive'
import { buildView } from './view'
import type { PgpService } from './pgp/service'
import { attachmentOf } from './attachments'
import { discover } from './providers/discover'
import { testConnection } from './mail/connection-test'
import { testGraph } from './graph/test'
import { addAccount, getAccount, listAccounts, reorderAccounts, updateAccount, validateSettings } from './accounts'
import { makeLocalOnly, removeAccount, updateServer } from './account-admin'
import { transferFolder, transferMessages } from './transfer'
import { getSettings, setSettings } from './settings'
import { prepareCompose, resolveOutbox, scheduledOutbox, sendCompose } from './compose-service'
import { applyRules, deleteRule, listRules, reorderRules, saveRule, type RuleActions } from './rules'
import { deleteTemplate, listTemplates, saveTemplate } from './templates'
import { deleteSignature, readSignatureImage, saveSignature, setDefaultSignature } from './signatures'
import { messageRaw, prepareOpen, previewAttachment, saveAllAttachments, saveAttachment } from './attachments'
import { writeFileAtomic } from './files'
import { discardDraft, flushDraft, saveDraft } from './drafts'
import { buildSearch } from './search'
import type { FileGrants } from './files'
import { AiService } from './ai/service'
import { OAuthService } from './oauth/oauth'
import { oauthProviderOf } from './accounts'
import type { FetchFn } from './ai/providers'
import { isArchiveId, isComposeMode } from '../shared/ipc'
import { readFile, rename, stat, writeFile } from 'node:fs/promises'
import { ContactSync } from './contact-sync'
import { unsubscribe } from './unsubscribe'
import { addFromMail, deleteContacts, deleteGroup, groupAddresses, listContacts, listContactsWithGroups, listGroups, mailAddresses, saveGroup, setGroupMembers, suggestGroups, mergeContacts, parseContactsFile, saveContact, toCsv, toVcards, type ParsedContact } from './contacts'

export interface CoreContext {
  db: Db
  blobs: BlobStore
  store: MailStore
  sync: SyncManager
  exports: ExportManager
  imports: ImportManager
  archives: ArchiveManager
  files: FileGrants
  dataDir: string
  appVersion: string
  sqlite: string
  secrets: Secrets
  /** Heslá len do zatvorenia aplikácie. */
  sessionSecrets: Secrets
  net: DiscoveryNet
  emit<E extends EventChannel>(ch: E, data: CoreEvents[E]): void
  /** Stiahnutie vzdialených obrázkov (v testoch sa dá nahradiť). */
  fetchRemote?: (urls: string[], opts?: { onLate?: () => void }) => Promise<Map<string, string>>
  /** Sieť pre AI (v testoch falošný server). */
  aiFetch?: FetchFn
  /** Prihlásenie cez Microsoft/Google – rovnaký objekt používa synchronizácia. */
  oauth?: OAuthService
  /** Synchronizácia adresára (v testoch sa dá nahradiť). */
  contactSync?: ContactSync
  /** OpenPGP – kľúčenka, šifrovanie a podpis. */
  pgp?: PgpService
}

export type Handlers = {
  [C in RequestChannel]: (data: CoreRequests[C][0]) => CoreRequests[C][1] | Promise<CoreRequests[C][1]>
}

function str(v: unknown, max = 500): string {
  return typeof v === 'string' ? v.slice(0, max) : ''
}

function err(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

/** ID správ kont (archív je len na čítanie – jeho záporné ID sa pri zmenách ignorujú). */
/** Akcie pravidiel cez synchronizáciu (rovnako ako ručný presun a príznaky). */
export function ruleActions(ctx: Pick<CoreContext, 'sync'>): RuleActions {
  return {
    move: (list, target) => void ctx.sync.moveMessages(list, target),
    setFlags: (list, change) => ctx.sync.setFlags(list, change)
  }
}

/** Filter stavu vybavenia (0–3); neplatné hodnoty sa vynechajú. */
function marks(v: unknown): MessageMark[] {
  return Array.isArray(v) ? [...new Set(v.filter((x): x is MessageMark => x === 0 || x === 1 || x === 2 || x === 3))] : []
}

function ids(v: unknown): number[] {
  return Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x) && x > 0).slice(0, 10_000) : []
}

function searchScope(data: { folderId?: unknown; accountId?: unknown; archiveId?: unknown } | undefined): {
  folderId: number | null
  accountId: number | null
  archiveId: number | null
} {
  return {
    folderId: Number.isInteger(data?.folderId) ? (data!.folderId as number) : null,
    accountId: Number.isInteger(data?.accountId) ? (data!.accountId as number) : null,
    archiveId: Number.isInteger(data?.archiveId) && (data!.archiveId as number) > 0 ? (data!.archiveId as number) : null
  }
}

export function createHandlers(ctx: CoreContext): Handlers {
  const oauth = ctx.oauth ?? new OAuthService({ secrets: ctx.secrets, sessionSecrets: ctx.sessionSecrets })
  ctx.oauth = oauth
  const contactSync =
    ctx.contactSync ??
    new ContactSync({
      db: ctx.db,
      emit: ctx.emit,
      token: (id) => oauth.accessToken(id, getAccount(ctx.db, id).passwordStorage),
      invalidate: (id) => oauth.invalidate(id),
      discoveryUrl: process.env['DOAR_CARDDAV_TEST_URL'] ? () => process.env['DOAR_CARDDAV_TEST_URL']! : undefined
    })
  ctx.contactSync = contactSync
  const ai = new AiService({
    db: ctx.db,
    secrets: ctx.secrets,
    sessionSecrets: ctx.sessionSecrets,
    emit: (ch, data) => ctx.emit(ch, data),
    fetch: ctx.aiFetch,
    getMessage: (id, opts) => Promise.resolve(handlers['messages.get']({ id, showRemote: opts?.showRemote === true }))
  })
  const pgp = (): PgpService => {
    if (!ctx.pgp) throw err('PGP_UNAVAILABLE', 'OpenPGP nie je dostupné')
    return ctx.pgp
  }
  const handlers: Handlers = {
    'app.info': async () => ({
      version: ctx.appVersion,
      coreNode: process.versions.node,
      sqlite: ctx.sqlite,
      dataDir: ctx.dataDir,
      secureStorage: await ctx.secrets.available().catch(() => false)
    }),

    'accounts.list': () => listAccounts(ctx.db),

    'accounts.discover': async (data) => {
      const r = await discover(str(data?.email, 320), str(data?.displayName, 200), ctx.net)
      // Prihlásenie cez poskytovateľa len vtedy, keď ho táto zostava má nastavené (registrácia aplikácie).
      const available = r.oauth ? oauth.available()[r.oauth] : false
      return { ...r, oauth: available ? r.oauth : null, unsupportedAuth: available ? null : r.unsupportedAuth }
    },

    'accounts.test': async (data) => {
      const settings = validateSettings(data?.settings)
      if (data?.oauth?.flowId) {
        // Microsoft: pošta cez Graph (IMAP a SMTP sa neoverujú).
        if (oauth.flowProvider(data.oauth.flowId) === 'microsoft') return testGraph(oauth.flowCredential(data.oauth.flowId).accessToken)
        const signedIn = oauth.flowEmail(data.oauth.flowId)
        return testConnection(signedIn ? { ...settings, email: signedIn, username: signedIn } : settings, oauth.flowCredential(data.oauth.flowId))
      }
      return testConnection(settings, str(data?.password, 4096))
    },

    'accounts.add': async (data) => {
      const contacts = oauth.flowHasContacts(data?.oauth?.flowId)
      const acc = await addAccount(ctx.db, ctx.secrets, ctx.sessionSecrets, data, oauth)
      ctx.emit('accounts.changed', null)
      ctx.sync.start(acc.id)
      // Gmail cez Google s povolenými kontaktmi: adresár sa začne synchronizovať hneď – ak ešte nie je
      // zapnutá iná synchronizácia a v Doare nie sú vlastné kontakty (tie by sa nahrali do Google bez opýtania).
      if (contacts && contactSync.enabledAccount() === null && contactSync.status().localOnly === 0) {
        try {
          contactSync.enable(acc.id)
        } catch {
          // konto nie je Gmail cez Google – nič
        }
      }
      return acc
    },

    'folders.list': () => ctx.store.listFolders(),

    'messages.list': (data) => {
      const folderId = data?.folderId === null ? null : Number.isInteger(data?.folderId) ? data.folderId : null
      const offset = Math.max(0, Math.floor(Number(data?.offset) || 0))
      const limit = Math.min(500, Math.max(1, Math.floor(Number(data?.limit) || 100)))
      if (isArchiveId(folderId)) return ctx.archives.listMessages(folderId!, offset, limit)
      const m = marks(data?.marks)
      if (data?.threads) return ctx.store.listThreads(folderId, offset, limit, m)
      return ctx.store.listMessages(folderId, offset, limit, m)
    },

    'messages.thread': (data) => {
      const id = Number(data?.id)
      return Number.isInteger(id) && id > 0 ? ctx.store.threadMessages(id) : []
    },

    'messages.get': async (data) => {
      const id = Number(data?.id)
      const opts = { showRemote: !!data?.showRemote, alwaysForSender: !!data?.alwaysForSender }
      if (isArchiveId(id)) return ctx.archives.view(id, opts)
      let row = ctx.store.message(id)
      if (!row) throw err('NOT_FOUND', 'Správa neexistuje')
      if (!row.blob_sha256) {
        await ctx.sync.get(row.account_id)?.fetchBodyNow(id)
        row = ctx.store.message(id)
        if (!row?.blob_sha256) throw err('BODY_UNAVAILABLE', 'Obsah správy ešte nie je stiahnutý a server nie je dostupný')
      }
      const raw = ctx.blobs.read(row.blob_sha256)
      return buildView(ctx, raw, { id: row.id, accountId: row.account_id, subject: row.subject, date: row.internal_date, sender: row.from_addr }, opts)
    },

    'messages.setFlags': (data) => {
      const change: { seen?: boolean; flagged?: boolean; mark?: MessageMark } = {}
      if (typeof data?.seen === 'boolean') change.seen = data.seen
      if (typeof data?.flagged === 'boolean') change.flagged = data.flagged
      if (data?.mark === 0 || data?.mark === 1 || data?.mark === 2 || data?.mark === 3) change.mark = data.mark
      ctx.sync.setFlags(ids(data?.ids), change)
    },

    'messages.item': (data) => {
      const id = Number(data?.id)
      return Number.isInteger(id) && id > 0 ? ctx.store.messageItem(id) : null
    },

    'messages.markFolderRead': (data) => {
      const folderId = data?.folderId === null ? null : Number.isInteger(data?.folderId) ? data.folderId : undefined
      if (folderId === undefined || isArchiveId(folderId)) throw err('INVALID', 'Neplatná požiadavka')
      const list = ctx.store.unreadIds(folderId)
      if (list.length) ctx.sync.setFlags(list, { seen: true })
      return { count: list.length }
    },

    'sync.now': async (data) => {
      await ctx.sync.syncNow(Number.isInteger(data?.accountId) ? data?.accountId : undefined)
    },

    'sync.status': () => ctx.sync.statuses(),

    'sync.reconnect': () => ctx.sync.reconnectAll(),

    'compose.prepare': (data) => {
      const mode = isComposeMode(data?.mode) ? data.mode : 'new'
      return prepareCompose(ctx, mode, Number.isInteger(data?.messageId) ? data.messageId : undefined)
    },

    'compose.send': (data) => sendCompose(ctx, data),

    'outbox.list': () => ctx.store.outboxItems(),

    'outbox.resolve': (data) => {
      const action = data?.action === 'discard' ? 'discard' : data?.action === 'resend' ? 'resend' : null
      if (!action || !Number.isInteger(data?.id)) throw Object.assign(new Error('Neplatná požiadavka'), { code: 'INVALID' })
      resolveOutbox(ctx, data.id, action)
    },

    'outbox.scheduled': (data) => {
      const action = data?.action === 'sendNow' ? 'sendNow' : data?.action === 'cancel' ? 'cancel' : null
      if (!action || !Number.isInteger(data?.id)) throw err('INVALID', 'Neplatná požiadavka')
      return scheduledOutbox(ctx, data.id, action)
    },

    'rules.list': () => listRules(ctx.db),
    'rules.save': (data) => saveRule(ctx.db, data),
    'rules.delete': (data) => {
      if (Number.isInteger(data?.id)) deleteRule(ctx.db, data.id)
    },
    'rules.reorder': (data) => reorderRules(ctx.db, ids(data?.ids)),
    'rules.run': (data) => {
      const folderId = Number(data?.folderId)
      if (!Number.isInteger(folderId) || folderId <= 0) throw err('INVALID', 'Neplatná požiadavka')
      const only = Number.isInteger(data?.ruleId) ? listRules(ctx.db).filter((r) => r.id === data.ruleId).map((r) => ({ ...r, enabled: true })) : undefined
      const { applied } = applyRules(ctx.db, ctx.store, ruleActions(ctx), ctx.store.listIds(folderId), only)
      return { applied }
    },

    'signatures.save': (data) => {
      const r = saveSignature(ctx.db, data)
      ctx.emit('accounts.changed', null)
      return r
    },
    'signatures.delete': (data) => {
      if (Number.isInteger(data?.id)) deleteSignature(ctx.db, data.id)
      ctx.emit('accounts.changed', null)
    },
    'signatures.setDefault': (data) => {
      setDefaultSignature(ctx.db, Number(data?.accountId), Number.isInteger(data?.id) ? (data.id as number) : null)
      ctx.emit('accounts.changed', null)
    },
    'signatures.readImage': (data) => readSignatureImage(ctx.files, str(data?.path, 4096)),

    'templates.list': () => listTemplates(ctx.db),
    'templates.save': (data) => saveTemplate(ctx.db, data),
    'templates.delete': (data) => {
      if (Number.isInteger(data?.id)) deleteTemplate(ctx.db, data.id)
    },

    'export.start': async (data) => {
      const path = typeof data?.path === 'string' ? data.path : ''
      // Povolenie cesty prichádza od main procesu iným kanálom – chvíľu naň počkáme.
      for (let i = 0; i < 20 && !ctx.exports.isAllowed(path); i++) await new Promise((r) => setTimeout(r, 50))
      const accountId = Number(data?.accountId)
      // Konto len v počítači: záloha vždy z lokálnych kópií (server nie je).
      const local = data?.source === 'local' || !!(ctx.db.prepare('SELECT local_only FROM accounts WHERE id = ?').get(accountId) as { local_only?: number } | undefined)?.local_only
      return ctx.exports.start(accountId, path, local ? 'local' : 'server')
    },

    'export.cancel': (data) => {
      if (Number.isInteger(data?.jobId)) ctx.exports.cancel(data.jobId)
    },

    'export.state': () => ctx.exports.state(),

    'import.peek': (data) => ctx.imports.peek(typeof data?.path === 'string' ? data.path : ''),
    'import.start': (data) => ctx.imports.start(data),
    'import.resume': async (data) => {
      if (!Number.isInteger(data?.jobId)) throw err('INVALID', 'Neplatná požiadavka')
      return ctx.imports.resume(data.jobId)
    },
    'import.cancel': (data) => {
      if (Number.isInteger(data?.jobId)) ctx.imports.cancel(data.jobId)
    },
    'import.discard': async (data) => {
      if (Number.isInteger(data?.jobId)) ctx.imports.discard(data.jobId)
    },
    'import.state': () => ctx.imports.state(),

    'archives.list': () => ctx.archives.list(),
    'archives.open': (data) => ctx.archives.open(typeof data?.path === 'string' ? data.path : ''),
    'archives.openEml': (data) => ctx.archives.openEml(typeof data?.path === 'string' ? data.path : ''),
    'archives.close': async (data) => {
      if (Number.isInteger(data?.archiveId)) await ctx.archives.close(data.archiveId)
    },

    'messages.move': (data) => {
      const special = data?.special === 'trash' || data?.special === 'archive' || data?.special === 'junk' || data?.special === 'inbox' ? data.special : undefined
      const folderId = Number.isInteger(data?.folderId) ? data.folderId : undefined
      if (!special && folderId === undefined) throw err('NO_TARGET', 'Chýba cieľ presunu')
      return ctx.sync.moveMessages(ids(data?.ids), { folderId, special })
    },

    'messages.deleteForever': (data) => ctx.sync.deleteForever(ids(data?.ids)),

    'messages.saveEml': async (data) => {
      const target = await ctx.files.require(str(data?.path, 4096), 'write')
      writeFileAtomic(target, await messageRaw(ctx, Number(data?.id)))
    },
    'attachments.save': (data) => saveAttachment(ctx, Number(data?.messageId), Number(data?.index), str(data?.path, 4096)),

    'attachments.saveAll': async (data) => ({ saved: await saveAllAttachments(ctx, Number(data?.messageId), str(data?.dir, 4096)) }),

    'attachments.prepareOpen': async (data) => ({ path: await prepareOpen(ctx, Number(data?.messageId), Number(data?.index)) }),
    'attachments.preview': (data) => previewAttachment(ctx, Number(data?.messageId), Number(data?.index)),

    'messages.search': (data) => {
      const fts = buildSearch(str(data?.query, 500), data?.filters ?? {})
      if (!fts) return { total: 0, items: [], notDownloaded: 0 }
      const offset = Math.max(0, Math.floor(Number(data?.offset) || 0))
      const limit = Math.min(500, Math.max(1, Math.floor(Number(data?.limit) || 100)))
      const scope = searchScope(data)
      if (isArchiveId(scope.folderId) || scope.archiveId !== null) return ctx.archives.search(fts, scope, offset, limit)
      return ctx.store.searchMessages(fts, scope, offset, limit, marks(data?.marks))
    },

    'messages.searchIds': (data) => {
      const fts = buildSearch(str(data?.query, 500), data?.filters ?? {})
      if (!fts) return []
      const scope = searchScope(data)
      if (isArchiveId(scope.folderId) || scope.archiveId !== null) return ctx.archives.searchIds(fts, scope)
      return ctx.store.searchIds(fts, scope, marks(data?.marks))
    },

    'accounts.get': async (data) => getAccount(ctx.db, Number(data?.id)),

    'accounts.update': async (data) => {
      const r = updateAccount(ctx.db, Number(data?.id), data?.patch ?? {})
      ctx.emit('accounts.changed', null)
      // Zapnuté zlučovanie priečinkov iných programov: hneď, nie až pri ďalšej synchronizácii.
      if (data?.patch?.mergeFolders === true) void ctx.sync.mergeOtherFolders(Number(data.id)).catch(() => {})
      return r
    },

    'accounts.updateServer': (data) => updateServer(ctx, Number(data?.id), data),

    'accounts.remove': (data) => removeAccount(ctx, Number(data?.id)),

    'accounts.makeLocal': (data) => makeLocalOnly(ctx, Number(data?.id)),

    'accounts.reorder': (data) => {
      reorderAccounts(ctx.db, data?.ids)
      ctx.emit('accounts.changed', null)
    },

    'addresses.suggest': (data) => {
      const q = str(data?.query, 200)
      // Skupiny z adresára najprv („Rodina“ vloží všetky adresy), potom jednotlivé adresy.
      const groups = suggestGroups(ctx.db, q).map((g) => ({ name: g.name, address: '', group: { id: g.id, members: g.members } }))
      return [...groups, ...ctx.store.suggestAddresses(q, Math.min(20, Math.max(1, Number(data?.limit) || 8)))]
    },

    'settings.get': () => getSettings(ctx.db),

    'settings.set': (data) => setSettings(ctx.db, data ?? {}),

    'drafts.save': (data) => saveDraft(ctx, data),

    'drafts.discard': (data) => {
      if (Number.isInteger(data?.draftId)) discardDraft(ctx, data.draftId)
    },

    'drafts.flush': (data) => {
      if (Number.isInteger(data?.draftId)) flushDraft(ctx, data.draftId)
    },

    'messages.undo': (data) => ctx.sync.undo(ids(data?.undo)),

    'messages.listIds': (data) => {
      const folderId = Number.isInteger(data?.folderId) ? (data!.folderId as number) : null
      if (isArchiveId(folderId)) return ctx.archives.listIds(folderId!)
      const m = marks(data?.marks)
      return data?.threads ? ctx.store.listThreadIds(folderId, m) : ctx.store.listIds(folderId, m)
    },

    'folders.create': async (data) => {
      const parentId = Number.isInteger(data?.parentId) ? (data!.parentId as number) : null
      return { folderId: await ctx.sync.createFolder(Number(data?.accountId), parentId, str(data?.name, 300)) }
    },

    'folders.delete': (data) => ctx.sync.deleteFolder(Number(data?.folderId)),
    'folders.mergeOffers': async () => ctx.sync.mergeOffers(),
    'folders.mergeAnswer': (data) => ctx.sync.answerMerge(Number(data?.accountId), data?.merge === true),
    'transfer.messages': (data) =>
      transferMessages(ctx, Array.isArray(data?.ids) ? data.ids.map(Number).filter(Number.isInteger).slice(0, 100_000) : [], Number(data?.folderId), data?.copy === true),

    'transfer.folder': (data) =>
      transferFolder(ctx, Number(data?.folderId), Number(data?.accountId), Number.isInteger(data?.parentId) ? (data!.parentId as number) : null, data?.copy === true),

    'folders.place': (data) => ctx.sync.placeFolder(Number(data?.folderId), Number(data?.anchorId), data?.edge === 'before' ? 'before' : 'after'),

    'folders.rename': (data) => ctx.sync.renameFolder(Number(data?.folderId), str(data?.name, 300), Number.isInteger(data?.parentId) ? (data!.parentId as number) : null),

    'contacts.list': (data) => listContactsWithGroups(ctx.db, str(data?.query, 200), Number.isInteger(data?.groupId) ? data!.groupId : undefined),
    'contacts.groups': () => listGroups(ctx.db),
    'contacts.groupSave': (data) => {
      const g = saveGroup(ctx.db, data)
      ctx.emit('contacts.changed', null)
      return g
    },
    'contacts.groupDelete': (data) => {
      if (Number.isInteger(data?.id)) deleteGroup(ctx.db, data.id)
      ctx.emit('contacts.changed', null)
    },
    'contacts.groupMembers': (data) => {
      setGroupMembers(ctx.db, Number(data?.groupId), { add: ids(data?.add), remove: ids(data?.remove) })
      ctx.emit('contacts.changed', null)
    },
    'contacts.groupAddresses': (data) => groupAddresses(ctx.db, Number(data?.groupId)),
    'contacts.fromMail': (data) => mailAddresses(ctx.db, str(data?.query, 200)),
    'contacts.save': (data) => {
      const c = saveContact(ctx.db, data)
      contactSync.changed()
      return c
    },
    'contacts.delete': (data) => {
      deleteContacts(ctx.db, ids(data?.ids))
      contactSync.changed()
    },
    'contacts.addFromMail': (data) => {
      const r = addFromMail(ctx.db, Array.isArray(data?.emails) ? data.emails.filter((e): e is string => typeof e === 'string') : [])
      contactSync.changed()
      return r
    },
    'contacts.import': async (data) => {
      const paths = Array.isArray(data?.paths) ? data.paths.filter((p): p is string => typeof p === 'string').slice(0, 50) : []
      const items: ParsedContact[] = []
      for (const p of paths) {
        const path = await ctx.files.require(p, 'read')
        const st = await stat(path)
        if (st.size > 50 * 1024 * 1024) throw err('FILE_TOO_LARGE', 'Súbor je príliš veľký')
        items.push(...parseContactsFile(path, await readFile(path)))
      }
      if (!items.some((i) => i.emails.length)) throw err('NO_CONTACTS', 'V súbore sa nenašli žiadne kontakty s e-mailovou adresou')
      const r = mergeContacts(ctx.db, items)
      contactSync.changed()
      return r
    },
    'messages.unsubscribe': (data) => unsubscribe(ctx, Number(data?.id)),
    'contacts.syncStatus': () => contactSync.status(),
    'contacts.syncEnable': (data) => contactSync.enable(Number(data?.accountId)),
    'contacts.syncDisable': () => contactSync.disable(),
    'contacts.syncNow': () => contactSync.syncNow(),
    'contacts.export': async (data) => {
      const path = await ctx.files.require(str(data?.path, 4096), 'write')
      const all = listContacts(ctx.db)
      const only = Array.isArray(data?.ids) && data.ids.length ? new Set(ids(data.ids)) : null
      const list = only ? all.filter((c) => only.has(c.id)) : all
      const part = `${path}.part`
      await writeFile(part, /\.csv$/i.test(path) ? toCsv(list) : toVcards(list), 'utf8')
      await rename(part, path)
      return { count: list.length }
    },

    'ai.config.get': () => ai.getConfig(),
    'ai.config.set': (data) => ai.setConfig(data ?? {}),
    'ai.models': (data) => ai.models(data),
    'ai.run': (data) => ai.run(data),
    'ai.cancel': (data) => ai.cancel(data?.requestId),

    'pgp.keys': () => pgp().list(),
    'pgp.generate': async (data) => {
      const k = await pgp().generate(str(data?.name, 200), str(data?.email, 320))
      ctx.emit('pgp.changed', null)
      return k
    },
    'pgp.import': async (data) => {
      let input: Buffer | string
      if (typeof data?.path === 'string' && data.path) {
        const path = await ctx.files.require(str(data.path, 4096), 'read')
        const st = await stat(path)
        if (st.size > 5 * 1024 * 1024) throw err('PGP_NO_KEYS', 'Súbor je príliš veľký na kľúč')
        input = await readFile(path)
      } else input = str(data?.text, 2_000_000)
      const r = await pgp().import(input, typeof data?.passphrase === 'string' ? data.passphrase.slice(0, 1000) : undefined)
      if (r.imported.length) ctx.emit('pgp.changed', null)
      return r
    },
    'pgp.importAttachment': async (data) => {
      const a = await attachmentOf(ctx, Number(data?.messageId), Number(data?.index))
      if (a.content.length > 5 * 1024 * 1024) throw err('PGP_NO_KEYS', 'Príloha je príliš veľká na kľúč')
      // Z prílohy len verejné kľúče – súkromný kľúč od niekoho iného nemá v kľúčenke čo hľadať.
      const r = await pgp().import(a.content, undefined, { publicOnly: true })
      if (r.imported.length) ctx.emit('pgp.changed', null)
      return r
    },
    'pgp.armored': (data) => ({ armored: pgp().armored(str(data?.fingerprint, 100)) }),
    'pgp.export': async (data) => {
      const path = await ctx.files.require(str(data?.path, 4096), 'write')
      const fpr = str(data?.fingerprint, 100)
      const text = data?.secret ? await pgp().exportSecret(fpr, typeof data.passphrase === 'string' ? data.passphrase : '') : pgp().armored(fpr)
      writeFileAtomic(path, Buffer.from(text, 'utf8'))
    },
    'pgp.delete': async (data) => {
      await pgp().delete(str(data?.fingerprint, 100))
      ctx.emit('pgp.changed', null)
    },
    'pgp.check': (data) => {
      const acc = getAccount(ctx.db, Number(data?.accountId))
      const emails = Array.isArray(data?.emails) ? data.emails.slice(0, 500).map((e) => str(e, 320)) : []
      return pgp().check(acc.email, emails)
    },

    'oauth.available': () => oauth.available(),
    'oauth.start': (data) => {
      if (data?.provider !== 'microsoft' && data?.provider !== 'google') throw err('OAUTH_NOT_CONFIGURED', 'Neznámy poskytovateľ')
      const text = data.text && typeof data.text === 'object' ? { title: str(data.text.title, 200), done: str(data.text.done, 500), failed: str(data.text.failed, 500) } : undefined
      return oauth.start({ provider: data.provider, loginHint: str(data.loginHint, 320) || undefined, lang: str(data.lang, 10), text, contacts: data.contacts === true })
    },
    'oauth.finish': (data) => oauth.finish(str(data?.flowId, 100)),
    'oauth.cancel': (data) => oauth.cancel(str(data?.flowId, 100)),
    'accounts.reauth': async (data) => {
      const id = Number(data?.id)
      const acc = getAccount(ctx.db, id)
      if (acc.authType !== 'oauth2') throw err('OAUTH_REQUIRED', 'Konto sa neprihlasuje cez poskytovateľa')
      const flowId = str(data?.flowId, 100)
      const provider = oauth.flowProvider(flowId)
      if (!provider || provider !== oauthProviderOf((ctx.db.prepare('SELECT provider_key FROM accounts WHERE id = ?').get(id) as { provider_key: string | null }).provider_key)) {
        throw err('OAUTH_WRONG_ACCOUNT', 'Prihlásenie u iného poskytovateľa')
      }
      const signedIn = oauth.flowEmail(flowId)
      if (signedIn && signedIn !== acc.email.toLowerCase()) throw err('OAUTH_WRONG_ACCOUNT', `Prihlásený je iný účet: ${signedIn}`)
      await oauth.saveForAccount(flowId, id, acc.passwordStorage)
      await ctx.sync.restart(id)
      ctx.emit('accounts.changed', null)
    }
  }
  return handlers
}

