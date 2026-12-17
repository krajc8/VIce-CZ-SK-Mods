# VIce-CZ-SK Mods

Správca modov pre GTA VI v slovenčine a češtine.

- **Katalóg modov z [PortWatch VI](https://portwatch-vi.xyz/mods/)** s popismi v slovenčine a češtine.
- **Automatická inštalácia** do zvoleného portu (VODKA, LarpCity, VIctory a ďalšie porty). Pred inštaláciou ukáže, kam pôjde ktorý súbor. Prepísané súbory zálohuje, takže mod sa dá čisto odinštalovať.
- **Kompatibilita** podľa hlásení z PortWatch: overené na tvojom porte, na príbuznom porte, alebo neoverené.
- **Čeština pre GTA VI** s aktualizáciami (ručne opravovaný preklad), inštalácia jedným klikom a automatická aktualizácia pri štarte.
- **Program sa aktualizuje sám** z GitHub Releases.

## Ako to funguje

| Čo | Odkiaľ |
| --- | --- |
| Zoznam modov, vydania, hlásenia | `https://portwatch-vi.xyz/api/lab/mods`, `data/community.json` |
| Preklady popisov | `catalog/translations.json` v tomto repozitári (denne ich obnovuje GitHub Actions) |
| Pravidlá inštalácie | `catalog/rules.json` v tomto repozitári |
| Súbory modov | vydania na GitHube / GitLabe / Codebergu daného modu (SHA-256 sa overí, ak ho server uvádza) |
| Čeština | vydanie so značkou `cestina` v tomto repozitári (`cestina.json`, `lt_ui.bin`, `lt_hook.dll`) |
| Nová verzia programu | vydanie so značkou `vX.Y.Z` a inštalačkou `VIce-CZ-SK-Mods-Setup-X.Y.Z.exe` |

### Kam idú súbory modu

Program rozhodne podľa obsahu balíka. Kde to nestačí, použije pravidlo z `catalog/rules.json`.

- `mods` – DLL a ASI mody (aj s `ViceHook.dll`) do priečinka mods portu. VODKA bez prenosného režimu používa `%LOCALAPPDATA%\VODKA\mods`.
- `plugins` – pluginy pre VISE (návod spomína priečinok `plugins`).
- `root` – balík má vlastné priečinky `mods/`, `plugins/`, `scripts/` alebo proxy DLL (`dxgi.dll`, `dinput8.dll`…). Zlúči sa s priečinkom portu, proxy DLL ide vedľa jeho `.exe`.
- `tool` – samostatný program (launcher, trainer s `.exe`). Rozbalí sa do vlastného priečinka a dá sa spustiť z programu.
- `manual` – vlastný inštalátor (`.bat`, `.cmd`). Program súbory stiahne, otvorí priečinok a zobrazí preložený návod.

### Neznámy port

Program prehľadá zvolené priečinky (aj o dve úrovne nižšie) a port rozpozná podľa `vodka.exe`, `bin\larp.exe`, `victory*.exe` alebo podľa názvu z PortWatch. Iný port s priečinkom `mods`/`plugins` zobrazí ako „iný port“. Ak port nerozpozná, v Nastaveniach sa dá ručne určiť, ktorý port z PortWatch to je, ako sa správa a kam idú mody.

## Vývoj

```
npm install
npm start            # spustí program
npm run typecheck    # striktný TypeScript
npm test             # testy rozhodovania o súboroch a kompatibility
npm run smoke        # celá skúška v dočasnom priečinku (falošné porty, skutočné stiahnutie modu, čeština)
npm run dist         # inštalačka do release/
```

### Preklad popisov

```
npm run translate                      # nové a zmenené mody
node scripts/translate-catalog.mjs --only vice-patch --force
```

Prekladá cez Gemini (`GEMINI_API_KEY`). Keď Gemini nejde (chýba kľúč alebo kredit), použije bezplatný Google Translate a Markdown, kód a odkazy pritom chráni. Strojové preklady sa pri ďalšom behu s funkčným Gemini preložia znova.

### Vydanie češtiny

```
npm run cestina                        # pripraví cestina-release/ (lt_ui.bin, lt_hook.dll, cestina.json)
node scripts/pack-cestina.mjs --publish  # nahrá ju na GitHub (vydanie `cestina`; token z GH_TOKEN, .github-token alebo prihlásenia v Gite)
```

Vo vývojovom režime (`npm start`) program použije lokálny `cestina-release/`, ak existuje.

### Vydanie programu

Zvýš `version` v `package.json`, vytvor značku `vX.Y.Z` a pošli ju na GitHub. Workflow `release.yml` zostaví inštalačku a priloží ju k vydaniu.

Licencia: MIT. Mody patria ich autorom a platia pre ne ich vlastné licencie.
