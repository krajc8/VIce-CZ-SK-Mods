import { app, type BrowserWindow } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { knownPorts, loadCatalog } from './catalog';
import { czechInfo, czechState, disableCzech, installCzech } from './czech';
import { exists } from './fsutil';
import { applyPlan, cancelPlan, checkDeps, isPlan, listInstalled, planInstall, uninstall } from './modinstall';
import { scanPorts } from './ports';
import { saveSettings } from './settings';

/**
 * Skúška celého programu (spúšťa sa len s VICEMODS_SMOKE=<dočasný priečinok>):
 * falošné porty VODKA a LarpCity, skutočná inštalácia a odinštalácia modu z GitHubu,
 * inštalácia a vypnutie češtiny, snímka obrazovky rozhrania. Nič mimo dočasného priečinka nemení.
 */
export async function runSmoke(win: BrowserWindow, root: string): Promise<void> {
  const log = (m: string): void => {
    process.stdout.write(`[smoke] ${m}\n`);
  };
  let failures = 0;
  const check = (ok: boolean, what: string): void => {
    if (!ok) failures++;
    log(`${ok ? 'OK  ' : 'FAIL'} ${what}`);
  };
  try {
    const ports = path.join(root, 'porty');
    const vodka = path.join(ports, 'VODKA-0.7.0');
    const larp = path.join(ports, 'Larp-1.4');
    await fs.mkdir(path.join(vodka, 'mods'), { recursive: true });
    await fs.writeFile(path.join(vodka, 'vodka.exe'), '');
    await fs.writeFile(path.join(vodka, 'vodka-portable.txt'), '');
    await fs.mkdir(path.join(larp, 'bin'), { recursive: true });
    await fs.writeFile(path.join(larp, 'bin', 'larp.exe'), '');
    await fs.writeFile(path.join(larp, 'BUILD.txt'), 'LarpCity v1.4 - Windows AMD\n');

    const s = await saveSettings({
      lang: 'sk',
      gameDir: root,
      portRoots: [ports],
      activePort: vodka,
      portOverrides: {},
      czechAutoUpdate: false,
      toolsDir: path.join(root, 'programy'),
    });
    const catalog = await loadCatalog('sk', true);
    check(catalog.mods.length > 100, `katalóg: ${catalog.mods.length} modov, ${catalog.ports.length} portov, chyba: ${catalog.error || '-'}`);
    const translated = catalog.mods.filter((m) => m.translated).length;
    log(`preložených popisov: ${translated}`);

    const found = await scanPorts(s, knownPorts());
    log(`porty: ${found.map((p) => `${p.name}=${p.family}/${p.buildKey}`).join(', ')}`);
    const pv = found.find((p) => p.family === 'vodka');
    const pl = found.find((p) => p.family === 'larp');
    check(pv !== undefined && pl !== undefined, 'rozpoznané porty VODKA a LarpCity');
    if (!pv || !pl) throw new Error('porty sa nerozpoznali');

    const mod = catalog.mods.find((m) => m.id === 'vice-patch');
    check(mod !== undefined, 'mod vice-patch je v katalógu');
    if (mod) {
      const plan = await planInstall(mod, pv, s, catalog.ports, 'smoke', () => undefined);
      if (!isPlan(plan)) {
        check(false, `plán inštalácie: ${plan.message}`);
      } else {
        log(`plán: ${plan.assetName} -> ${plan.kind}, ${plan.entries.length} súborov, checksum ${plan.checksum}`);
        for (const e of plan.entries) log(`   ${e.from} -> ${e.to}`);
        check(plan.kind === 'mods' && plan.entries.every((e) => e.to.startsWith(pv.modsDir)), 'súbory idú do VODKA\\mods');
        const r = await applyPlan(plan.planId, s);
        check(r.ok, `inštalácia: ${r.message}`);
        check(plan.entries.every((e) => exists(e.to)), 'súbory sú na disku');
        const inst = (await listInstalled()).find((m) => m.id === 'vice-patch');
        check(inst !== undefined && inst.files.length === plan.entries.length, 'záznam o inštalácii');
        const u = await uninstall('vice-patch', pv.dir, pv, 'sk');
        check(u.ok && plan.entries.every((e) => !exists(e.to)), `odinštalácia: ${u.message}`);
        check(exists(pv.modsDir), 'priečinok mods ostal');
      }
    }

    // závislosti: OpenVault potrebuje VISE – doinštaluje sa sám pred modom
    const ov = catalog.mods.find((m) => m.id === 'openvault');
    for (const port of ov ? [pv, pl] : []) {
      if (!ov) break;
      const tag = `[${port.family}]`;
      const exeDir = path.dirname(port.exe);
      const plan = await planInstall(ov, port, s, catalog.ports, 'smoke-deps', () => undefined);
      if (!isPlan(plan)) {
        check(false, `${tag} plán openvault: ${plan.message}`);
        continue;
      }
      log(`${tag} závislosti openvault: ${plan.deps.map((d) => `${d.name}=${d.state}/${d.source}/${d.modId}`).join(', ') || '-'}`);
      check(plan.deps.some((d) => d.state === 'auto' && d.modId === 'vise'), `${tag} openvault: VISE sa doinštaluje automaticky`);
      check(plan.entries.every((e) => e.to.startsWith(path.join(exeDir, 'plugins'))), `${tag} pluginy idú vedľa .exe: ${path.relative(port.dir, plan.entries[0]?.to ?? '')}`);
      const r = await applyPlan(plan.planId, s);
      check(r.ok, `${tag} inštalácia openvault + VISE: ${r.message}`);
      const list = await listInstalled();
      const vise = list.find((m) => m.id === 'vise' && m.port === port.dir);
      check(vise?.kind === 'script' && list.some((m) => m.id === 'openvault' && m.port === port.dir), `${tag} záznamy: VISE (inštalátor) aj OpenVault`);
      check(exists(path.join(exeDir, 'vise_core.dll')) && exists(path.join(exeDir, 'xinput1_4.dll')), `${tag} vise_core.dll a xinput1_4.dll sú vedľa .exe`);
      check(plan.entries.every((e) => exists(e.to)), `${tag} OpenVault je na disku`);
      const again = await checkDeps('openvault', port, 'sk');
      check(again.length === 0, `${tag} po inštalácii nič nechýba (${again.map((d) => d.name).join(', ') || '-'})`);
      // ďalší plugin už VISE nežiada – je v porte
      const p2 = await planInstall(ov, port, s, catalog.ports, 'smoke-deps', () => undefined);
      if (isPlan(p2)) {
        check(p2.deps.length === 0, `${tag} preinštalovanie: VISE sa už nežiada`);
        await cancelPlan(p2.planId);
      }
      await uninstall('openvault', port.dir, port, 'sk');
      const uv = await uninstall('vise', port.dir, port, 'sk');
      check(uv.ok && !exists(path.join(exeDir, 'vise_core.dll')) && !exists(vise?.toolDir ?? ''), `${tag} odinštalácia VISE: ${uv.message}`);
    }
    // knižnica, ktorú musí dodať port (imgui.dll) – nedá sa doinštalovať, len upozorní
    const speedo = catalog.mods.find((m) => m.id === 'lard-s-speedometer');
    if (speedo) {
      const plan = await planInstall(speedo, pl, s, catalog.ports, 'smoke-deps', () => undefined);
      if (isPlan(plan)) {
        log(`závislosti speedometer: ${plan.deps.map((d) => `${d.name}=${d.state}/${d.source}`).join(', ') || '-'}; varovania: ${plan.warnings.length}`);
        check(plan.deps.some((d) => d.name === 'imgui.dll' && d.state === 'missing' && d.source === 'host'), 'speedometer: imgui.dll chýba (dodáva port)');
        check(plan.warnings.some((w) => w.includes('enabled = false')), 'speedometer: upozornenie na vypnutú verziu');
        await cancelPlan(plan.planId);
      } else {
        log(`plán speedometer: ${plan.message}`);
      }
    }

    // ďalšie mody len naplánovať (stiahnuť a rozhodnúť, kam patria) – nič sa nezapíše
    for (const id of ['riptide', 'openvault', 'vi-trainer', 'vice-living', 'ez-kerosene']) {
      const m = catalog.mods.find((x) => x.id === id);
      if (!m) {
        log(`---- ${id}: nie je v katalógu`);
        continue;
      }
      const p = await planInstall(m, pv, s, catalog.ports, 'smoke', () => undefined);
      if (isPlan(p)) {
        log(`plán ${id}: ${p.assetName} -> ${p.kind} (${p.entries.length} súborov, ${p.checksum}) ${p.entries.slice(0, 3).map((e) => path.relative(pv.dir, e.to)).join(', ')}`);
        await cancelPlan(p.planId);
      } else {
        log(`plán ${id}: ${p.message}`);
      }
    }

    check((await czechState(pl)) === 'none', 'čeština v LarpCity: none');
    const ci = await czechInfo(true);
    check(ci.available, `manifest češtiny: ${ci.version || '-'} (${exists(path.join(process.env['VICEMODS_CZECH_DIR'] ?? (app.isPackaged ? '' : path.join(app.getAppPath(), 'cestina-release')), 'cestina.json')) ? 'lokálny' : 'GitHub'}), chyba: ${ci.error || '-'}`);
    const cz =await installCzech(pl, 'sk', 'smoke', () => undefined);
    check(cz.ok, `inštalácia češtiny: ${cz.message}`);
    check(exists(path.join(pl.modsDir, 'lt_hook.dll')) && exists(path.join(pl.dir, 'packs', 'lt_ui.bin')), 'súbory češtiny na mieste');
    check((await czechState(pl)) === 'current', 'čeština: current');
    const off = await disableCzech(pl, 'sk');
    check(off.ok && (await czechState(pl)) === 'disabled', 'čeština vypnutá');

    // rozhranie so zoznamom modov a detailom
    win.webContents.reload();
    await new Promise<void>((r) => win.webContents.once('did-finish-load', () => r()));
    await new Promise((r) => setTimeout(r, 5000));
    const shot = process.env['VICEMODS_SMOKE_SHOT'];
    if (shot) {
      await fs.writeFile(shot, (await win.webContents.capturePage()).toPNG());
      await win.webContents.executeJavaScript(
        "document.querySelectorAll('.mod')[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true })); true",
      );
      await new Promise((r) => setTimeout(r, 2500));
      win.webContents.invalidate();
      await new Promise((r) => setTimeout(r, 500));
      await fs.writeFile(shot.replace(/\.png$/i, '-detail.png'), (await win.webContents.capturePage()).toPNG());
      const ui: unknown = await win.webContents.executeJavaScript(
        "[document.querySelectorAll('#catChips .chip').length, document.querySelectorAll('.mod .port-strip').length, Array.from(document.querySelectorAll('#drawerPanel .prow')).map((r) => r.textContent).join(' | ')].join(' ; ')",
      );
      log(`UI kategórie ; karty s pásikom portov ; porty v detaile: ${String(ui)}`);
      const tabState: unknown = await win.webContents.executeJavaScript(
        "document.getElementById('drawer')?.classList.add('hidden'); document.getElementById('tabCzech')?.click(); document.querySelector('.tab.active')?.id + ' / ' + document.getElementById('view-czech')?.className",
      );
      log(`záložka po kliknutí: ${String(tabState)}`);
      await new Promise((r) => setTimeout(r, 1500));
      const prog: unknown = await win.webContents.executeJavaScript(
        "(() => { const p = document.querySelector('.czprog'); if (!p) return 'CHÝBA'; const w = Array.from(p.querySelectorAll('.seg')).map((s) => s.style.width).join(' + '); return p.innerText.replace(/\\s+/g, ' ') + ' ; úseky: ' + w; })()",
      );
      log(`postup češtiny: ${String(prog)}`);
      check(typeof prog === 'string' && !prog.startsWith('CHÝBA'), 'ukazovateľ postupu češtiny');
      await new Promise((r) => setTimeout(r, 2500));
      win.webContents.invalidate();
      await new Promise((r) => setTimeout(r, 500));
      await fs.writeFile(shot.replace(/\.png$/i, '-czech.png'), (await win.webContents.capturePage()).toPNG());
      log(`snímky: ${shot}`);
    }

    // aktualizácia programu: kontrola z Nastavení (tlačidlo „Skontrolovať aktualizácie“)
    await win.webContents.executeJavaScript("document.getElementById('drawer')?.classList.add('hidden'); document.getElementById('tabSettings')?.click(); true");
    await new Promise((r) => setTimeout(r, 800));
    await win.webContents.executeJavaScript(
      "(() => { const b = Array.from(document.querySelectorAll('#updateBox button')).find((x) => /aktualiz/i.test(x.textContent ?? '')); b?.click(); return !!b; })()",
    );
    let upd = '';
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const t: unknown = await win.webContents.executeJavaScript("(document.getElementById('updateBox')?.innerText ?? 'CHÝBA').replace(/\\s+/g, ' ')");
      upd = String(t);
      if (!/Kontrolujem|Kontroluji/.test(upd) && /skontrolované|zkontrolováno/i.test(upd)) break;
    }
    log(`aktualizácia programu: ${upd}`);
    check(/Nainštalovaná verzia|Nainstalovaná verze/.test(upd) && /skontrolované|zkontrolováno/i.test(upd) && !/zlyhala|selhala/.test(upd), 'sekcia aktualizácie programu');
  } catch (e) {
    failures++;
    log(`FAIL výnimka: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  }
  log(failures === 0 ? 'VŠETKO OK' : `CHÝB: ${failures}`);
  app.exit(failures === 0 ? 0 : 1);
}
