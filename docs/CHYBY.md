# Chyby Doaru

Zoznam nahlásených a ešte nevydaných chýb. Pri oprave chybu presuň do „Opravené“ s číslom verzie.
Každý, kto pracuje na Doare (aj nový chat), si tento súbor prečíta spolu s `docs/ROZHODNUTIA.md`.

## Otvorené

### 1. „Zachránené“: Odstrániť a ďalšie tlačidlá nič neurobia (nahlásené 2026-12-09, verzia 1.2.0)

**Čo sa deje:** keď na serveri naraz zmizne veľa správ (vymazané na webe alebo v mobile), Doar uloží ich kópie
do súboru a otvorí ho ako archív „Zachránené – <konto>“ (ľavý panel). Archív je len na čítanie. Pri výbere
viacerých správ z neho sa však ukážu tlačidlá Označiť ako prečítané / Archivovať / Presunúť do priečinka /
Označiť ako spam / Odstrániť – a nič neurobia (`writable()` v `actions.svelte.ts` archívne správy potichu
vyfiltruje). Rovnako kláves Delete mlčí.

**Oprava (pripravená, nevydaná):**
- `src/renderer/src/components/Reader.svelte` – pri výbere len archívnych správ namiesto tlačidiel
  „Archív – len na čítanie“ a vysvetlenie (`archive.cannotDelete`).
- `src/renderer/src/lib/actions.svelte.ts` – `remove()`: ak sú vybrané len archívne správy, ukáže toast
  `archive.cannotDelete` namiesto mlčania.
- nový text `archive.cannotDelete` vo všetkých 9 jazykoch.

Celá oprava ako patch (použitie: `git apply` s obsahom bloku nižšie):

```diff
diff --git a/src/renderer/src/components/Reader.svelte b/src/renderer/src/components/Reader.svelte
index 9a2c9d1..1c4f3e7 100644
--- a/src/renderer/src/components/Reader.svelte
+++ b/src/renderer/src/components/Reader.svelte
@@ -258,6 +258,11 @@ img{max-width:100%;height:auto}.doar-inline-img{margin:12px 0}table{max-width:10
     {@const items = itemsById(ids)}
     <div class="multi">
       <p class="count">{t('reader.multi', { n: ids.length })}</p>
+      {#if ids.every((id) => isArchiveId(id))}
+        <!-- Správy z archívu (aj „Zachránené“): len na čítanie – žiadne tlačidlá, ktoré by nič neurobili. -->
+        <p class="readonly-note"><Icon name="archive" size={14} /> {t('archive.readOnly')}</p>
+        <p class="readonly-hint">{t('archive.cannotDelete')}</p>
+      {:else}
       <div class="multi-actions">
         <button class="btn" onclick={() => void setFlags(ids, { seen: items.some((m) => !m.seen) })}>
           {items.some((m) => !m.seen) ? t('reader.markRead') : t('reader.markUnread')}
@@ -267,6 +272,7 @@ img{max-width:100%;height:auto}.doar-inline-img{margin:12px 0}table{max-width:10
         <button class="btn" onclick={() => toggleSpam(ids)}>{allInJunk(ids) ? t('actions.notSpam') : t('actions.spam')}</button>
         <button class="btn danger" onclick={() => remove(ids)}><Icon name="trash" />{allInTrash(ids) ? t('actions.deleteForever') : t('actions.delete')}</button>
       </div>
+      {/if}
     </div>
   {:else if mail.selectedId === null}
     <p class="empty">{t('reader.empty')}</p>
@@ -771,4 +777,18 @@ img{max-width:100%;height:auto}.doar-inline-img{margin:12px 0}table{max-width:10
     text-overflow: ellipsis;
     white-space: nowrap;
   }
+  .readonly-note {
+    display: flex;
+    align-items: center;
+    gap: 0.35rem;
+    margin: 0.2rem 0 0;
+    color: var(--text-muted);
+  }
+  .readonly-hint {
+    max-width: 30rem;
+    margin: 0.4rem auto 0;
+    text-align: center;
+    font-size: 0.85rem;
+    color: var(--text-muted);
+  }
 </style>
diff --git a/src/renderer/src/i18n/cs.json b/src/renderer/src/i18n/cs.json
index c3e135a..9915ad5 100644
--- a/src/renderer/src/i18n/cs.json
+++ b/src/renderer/src/i18n/cs.json
@@ -1081,5 +1081,6 @@
   "errors.SECURE_STORAGE_UNAVAILABLE": "Šifrované úložiště systému není dostupné.",
   "errors.AI_ENCRYPTED": "Šifrovaná zpráva se AI neposílá.",
   "lock.warnTitle": "Zapomenuté heslo nelze obnovit",
-  "lock.consent": "Rozumím a chci hlavní heslo zapnout"
+  "lock.consent": "Rozumím a chci hlavní heslo zapnout",
+  "archive.cannotDelete": "Zprávy v archivu jsou jen pro čtení a nelze je smazat – soubor se nikdy nemění. Celý archiv z Doaru odstraníte křížkem × u jeho názvu v levém panelu (soubor zůstane na disku)."
 }
diff --git a/src/renderer/src/i18n/de.json b/src/renderer/src/i18n/de.json
index 989a1c2..03efa9f 100644
--- a/src/renderer/src/i18n/de.json
+++ b/src/renderer/src/i18n/de.json
@@ -1081,5 +1081,6 @@
   "errors.SECURE_STORAGE_UNAVAILABLE": "Der verschlüsselte Systemspeicher ist nicht verfügbar.",
   "errors.AI_ENCRYPTED": "Verschlüsselte Nachrichten werden nicht an die KI gesendet.",
   "lock.warnTitle": "Ein vergessenes Passwort lässt sich nicht wiederherstellen",
-  "lock.consent": "Ich verstehe das und möchte das Hauptpasswort einschalten"
+  "lock.consent": "Ich verstehe das und möchte das Hauptpasswort einschalten",
+  "archive.cannotDelete": "Nachrichten in einem Archiv sind schreibgeschützt und können nicht gelöscht werden – die Datei wird nie geändert. Das ganze Archiv entfernen Sie mit dem × neben seinem Namen im linken Bereich (die Datei bleibt auf dem Datenträger)."
 }
diff --git a/src/renderer/src/i18n/en.json b/src/renderer/src/i18n/en.json
index 80f0741..0b9241b 100644
--- a/src/renderer/src/i18n/en.json
+++ b/src/renderer/src/i18n/en.json
@@ -1081,5 +1081,6 @@
   "errors.SECURE_STORAGE_UNAVAILABLE": "The system's encrypted storage is not available.",
   "errors.AI_ENCRYPTED": "Encrypted messages are not sent to AI.",
   "lock.warnTitle": "A forgotten password cannot be recovered",
-  "lock.consent": "I understand and want to turn on the master password"
+  "lock.consent": "I understand and want to turn on the master password",
+  "archive.cannotDelete": "Messages in an archive are read-only and cannot be deleted – the file is never changed. Remove the whole archive from Doar with the × next to its name in the left panel (the file stays on disk)."
 }
diff --git a/src/renderer/src/i18n/es.json b/src/renderer/src/i18n/es.json
index 67f2bfa..dd4a48e 100644
--- a/src/renderer/src/i18n/es.json
+++ b/src/renderer/src/i18n/es.json
@@ -1081,5 +1081,6 @@
   "errors.SECURE_STORAGE_UNAVAILABLE": "El almacenamiento cifrado del sistema no está disponible.",
   "errors.AI_ENCRYPTED": "Los mensajes cifrados no se envían a la IA.",
   "lock.warnTitle": "Una contraseña olvidada no se puede recuperar",
-  "lock.consent": "Lo entiendo y quiero activar la contraseña maestra"
+  "lock.consent": "Lo entiendo y quiero activar la contraseña maestra",
+  "archive.cannotDelete": "Los mensajes de un archivo son de solo lectura y no se pueden eliminar: el archivo nunca se modifica. Quite todo el archivo de Doar con la × junto a su nombre en el panel izquierdo (el archivo se queda en el disco)."
 }
diff --git a/src/renderer/src/i18n/fr.json b/src/renderer/src/i18n/fr.json
index f512cf1..00f3fb4 100644
--- a/src/renderer/src/i18n/fr.json
+++ b/src/renderer/src/i18n/fr.json
@@ -1081,5 +1081,6 @@
   "errors.SECURE_STORAGE_UNAVAILABLE": "Le stockage chiffré du système n'est pas disponible.",
   "errors.AI_ENCRYPTED": "Les messages chiffrés ne sont pas envoyés à l'IA.",
   "lock.warnTitle": "Un mot de passe oublié ne peut pas être récupéré",
-  "lock.consent": "J'ai compris et je veux activer le mot de passe principal"
+  "lock.consent": "J'ai compris et je veux activer le mot de passe principal",
+  "archive.cannotDelete": "Les messages d'une archive sont en lecture seule et ne peuvent pas être supprimés – le fichier n'est jamais modifié. Retirez toute l'archive de Doar avec le × à côté de son nom dans le panneau de gauche (le fichier reste sur le disque)."
 }
diff --git a/src/renderer/src/i18n/he.json b/src/renderer/src/i18n/he.json
index 4c58043..ec36d30 100644
--- a/src/renderer/src/i18n/he.json
+++ b/src/renderer/src/i18n/he.json
@@ -1081,5 +1081,6 @@
   "errors.SECURE_STORAGE_UNAVAILABLE": "האחסון המוצפן של המערכת אינו זמין.",
   "errors.AI_ENCRYPTED": "הודעות מוצפנות אינן נשלחות ל-AI.",
   "lock.warnTitle": "לא ניתן לשחזר סיסמה שנשכחה",
-  "lock.consent": "הבנתי ואני רוצה להפעיל סיסמה ראשית"
+  "lock.consent": "הבנתי ואני רוצה להפעיל סיסמה ראשית",
+  "archive.cannotDelete": "הודעות בארכיון הן לקריאה בלבד ולא ניתן למחוק אותן – הקובץ לעולם אינו משתנה. כדי להסיר את כל הארכיון מ-Doar לחצו על × ליד שמו בחלונית השמאלית (הקובץ יישאר בדיסק)."
 }
diff --git a/src/renderer/src/i18n/hu.json b/src/renderer/src/i18n/hu.json
index cfcf643..3b44880 100644
--- a/src/renderer/src/i18n/hu.json
+++ b/src/renderer/src/i18n/hu.json
@@ -1081,5 +1081,6 @@
   "errors.SECURE_STORAGE_UNAVAILABLE": "A rendszer titkosított tárolója nem érhető el.",
   "errors.AI_ENCRYPTED": "A titkosított levél nem kerül az MI-hez.",
   "lock.warnTitle": "Az elfelejtett jelszó nem állítható vissza",
-  "lock.consent": "Megértettem, és be szeretném kapcsolni a mesterjelszót"
+  "lock.consent": "Megértettem, és be szeretném kapcsolni a mesterjelszót",
+  "archive.cannotDelete": "Az archívumban lévő levelek csak olvashatók, nem törölhetők – a fájl sosem változik. A teljes archívumot a bal oldali panelen a neve melletti × gombbal távolíthatja el (a fájl a lemezen marad)."
 }
diff --git a/src/renderer/src/i18n/ru.json b/src/renderer/src/i18n/ru.json
index 04d563c..e804c75 100644
--- a/src/renderer/src/i18n/ru.json
+++ b/src/renderer/src/i18n/ru.json
@@ -1081,5 +1081,6 @@
   "errors.SECURE_STORAGE_UNAVAILABLE": "Зашифрованное хранилище системы недоступно.",
   "errors.AI_ENCRYPTED": "Зашифрованные письма не отправляются ИИ.",
   "lock.warnTitle": "Забытый пароль восстановить нельзя",
-  "lock.consent": "Я понимаю и хочу включить главный пароль"
+  "lock.consent": "Я понимаю и хочу включить главный пароль",
+  "archive.cannotDelete": "Письма в архиве доступны только для чтения и не удаляются – файл никогда не изменяется. Весь архив можно убрать из Doar крестиком × рядом с его названием на левой панели (файл останется на диске)."
 }
diff --git a/src/renderer/src/i18n/sk.json b/src/renderer/src/i18n/sk.json
index b8311cf..e8e922a 100644
--- a/src/renderer/src/i18n/sk.json
+++ b/src/renderer/src/i18n/sk.json
@@ -1081,5 +1081,6 @@
   "errors.SECURE_STORAGE_UNAVAILABLE": "Šifrované úložisko systému nie je dostupné.",
   "errors.AI_ENCRYPTED": "Zašifrovaná správa sa AI neposiela.",
   "lock.warnTitle": "Zabudnuté heslo sa nedá obnoviť",
-  "lock.consent": "Rozumiem a chcem hlavné heslo zapnúť"
+  "lock.consent": "Rozumiem a chcem hlavné heslo zapnúť",
+  "archive.cannotDelete": "Správy v archíve sú len na čítanie a nedajú sa vymazať – súbor sa nikdy nemení. Celý archív z Doaru odstránite krížikom × pri jeho názve v ľavom paneli (súbor zostane na disku)."
 }
diff --git a/src/renderer/src/lib/actions.svelte.ts b/src/renderer/src/lib/actions.svelte.ts
index b07b3fa..c45a6af 100644
--- a/src/renderer/src/lib/actions.svelte.ts
+++ b/src/renderer/src/lib/actions.svelte.ts
@@ -184,7 +184,11 @@ export async function undoLast(): Promise<void> {
 /** Del: do Koša; v Koši natrvalo (s potvrdením). */
 export function remove(list: number[]): void {
   const ids = writable(list)
-  if (!ids.length) return
+  // Správy z archívu (aj „Zachránené“) sa nemažú – súbor archívu sa nikdy nemení. Povedať prečo, nie mlčať.
+  if (!ids.length) {
+    if (list.some((id) => isArchiveId(id))) showToast(t('archive.cannotDelete'))
+    return
+  }
   if (allInTrash(ids)) void removeForever(ids)
   else void moveTo(ids, { special: 'trash' })
 }
```

## Opravené

(zatiaľ nič)
