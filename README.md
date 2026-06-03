# Mysak Rezervace

Rezervační aplikace pro testovací provoz Mysák terasy. Frontend single-HTML / vanilla JS, backend Google Apps Script web app nad Google Sheets, emaily přes Resend.

```
.
├── apps_script.gs       # backend — Google Apps Script web app
├── dist/                # statický frontend (pro Render publish path)
│   ├── index.html
│   ├── fonts/           # Gotham Book + Ultra
│   └── img/             # Mysák logo + symbol
├── brand/               # zdrojové brand assety (PNG/zip)
├── docker-compose.yml   # nginx kontejner pro mini deploy
├── nginx.conf
├── render.yaml          # Render Static Site config
└── README.md
```

## Backend (Google Apps Script)

1. https://script.google.com → **New project**, vlož `apps_script.gs`
2. Project Settings → **Script properties** → přidej `RESEND_API_KEY = re_...`
3. Save, vyber funkci `authorizeExternalFetch` a klikni **▶ Run** — autorizuje OAuth scope na Sheets + UrlFetchApp
4. **Deploy → New deployment → Web app**
   - Execute as: **Me**
   - Who has access: **Anyone** (ne "Anyone with Google account")
5. Zkopíruj `/exec` URL → vlož do `dist/index.html` jako `API_URL`

Při každé úpravě skriptu: **Manage deployments → tužka → Version: New version → Deploy** (jinak `/exec` jede starou verzi).

## Frontend deploys

Tři paralelní cesty, všechny servují stejný `dist/`:

### Render (Static Site)
Repo má `render.yaml`. Stačí:
1. Render Dashboard → **New → Static Site** → connect GitHub repo
2. Render auto-detekuje config a deployuje při push do `main`

### Mac mini (mysak.kedlubna.com)
```bash
rsync -az --delete dist/ kedlubna@kedlubna--mac-mini.tailfa60e5.ts.net:~/server/apps/mysak-web/dist/
```
Container `mysak-web` (nginx:alpine, port 8004), ingress přes cloudflared.

### Lokálně
```bash
open dist/index.html
```
Apps Script `ContentService` posílá `Access-Control-Allow-Origin: *`, takže `file://` origin funguje. POST body posíláme jako `text/plain` aby nevyvolal CORS preflight.

## Datový model

Google Sheet — schema:

| Řádek | Obsah |
|---|---|
| volný / varovný text | (typicky řádek 1) |
| datum dne | mergnuté přes všechny sloty daného dne |
| časy slotů | jeden sloup = jeden slot |
| 10 řádků míst | příjmení = obsazeno, prázdná buňka = volné |

Mezi dny prázdný sloupec jako oddělovač.

**Parser je tolerantní** — najde řádek s daty dynamicky (řádek s nejvíc datumovými hodnotami v prvních 12 řádcích) a od něj odvodí time row (+1) a seat rows (+2..+11). Nezáleží na konkrétní pozici v tabulce. Apps Script musí mít filtr `year >= 1990` aby si nesplet řádek dat s řádkem časů (Sheets ukládá časy jako Date objekt s rokem 1899).

**Čtení = CSV export, ne gviz.** Endpoint `/gviz/tq` má bug: drop-uje hodnoty které nematchují inferred column type (např. `9:00` v buňce sloupce typu `date` se vůbec nevrátí). CSV export endpoint `/export?format=csv` vrací co je vidět v UI.

## Race conditions + validace

`doPost` zamyká skript přes `LockService.getScriptLock()` (timeout 10s) a re-čte aktuální počet volných míst. Pokud nezbývá tolik kolik klient žádá, vrátí `"Volných míst je už jen N."`.

Před zápisem ověřuje, že `date + time` z klienta odpovídá obsahu detekovaných buněk. Pokud manažer mezitím tabulku restrukturalizoval, klient dostane `"Slot se mezitím změnil, načti stránku znovu."`

## Email

Po úspěšném zápisu se posílá branded HTML email přes Resend API. Z `Myšák Rezervace <rezervace@sberatelskekarty.ambi.cz>`. Klíč v Script Properties (`RESEND_API_KEY`).

Pokud `RESEND_API_KEY` chybí, rezervace projde a v response je `emailStatus: 'skipped'`. Email failure neblokuje rezervaci — booking je success-of-truth.
