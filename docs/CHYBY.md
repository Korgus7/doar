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

**Oprava (v kóde, nevydaná – vyjde v 1.2.1):**
- `src/renderer/src/components/Reader.svelte` – pri výbere len archívnych správ namiesto tlačidiel
  „Archív – len na čítanie“ a vysvetlenie (`archive.cannotDelete`).
- `src/renderer/src/lib/actions.svelte.ts` – `remove()`: ak sú vybrané len archívne správy, ukáže toast
  `archive.cannotDelete` namiesto mlčania.
- nový text `archive.cannotDelete` vo všetkých 9 jazykoch.

Oprava je v kóde (commit „Oprava: Zachránené…“), čaká na vydanie 1.2.1.

## Opravené

(zatiaľ nič)
