/**
 * Rauchtest des fertigen Builds, vor dem Upload.
 *
 *     pnpm run build && pnpm run rauchtest
 *
 * `tsc`, die Tests und ein grüner Build sagen nichts darüber, ob die Karte im
 * Browser steht. Dieser Lauf serviert `dist/` per `vite preview`, öffnet die
 * Seite im installierten Chrome und bricht ab, wenn
 *
 *   - ein Laufzeitfehler fällt,
 *   - Kopf, Betreiberzeile oder die Zeichenfläche der Karte fehlen,
 *   - eine eigene Datei fehlt oder mit 400 oder mehr beantwortet wird.
 *
 * Ob die Karte fertig lädt, wird gemeldet, aber nicht gewertet: Grundstil und
 * Kacheln kommen von einem fremden Server, und dessen Ausfall soll keinen
 * Upload aufhalten.
 *
 * Nicht geprüft: Bedienung, Panel, Suche, die Ansicht am Handy.
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { chromium } from "playwright-core";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Der base-Pfad steht im gebauten index.html, je Ziel ein anderer.
// /assets/zaehler.js gehört der Domain, der längste Präfix gewinnt.
const html = readFileSync(resolve(root, "dist/index.html"), "utf8");
const base = [...html.matchAll(/(?:src|href)="([^"]*?)assets\//g)]
  .map((m) => m[1])
  .sort((a, b) => b.length - a.length)[0];

const port = await new Promise((ok, nein) => {
  const probe = net.createServer();
  probe.once("error", nein);
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => ok(port));
  });
});
const herkunft = `http://127.0.0.1:${port}`;

const server = spawn(
  process.execPath,
  [resolve(root, "node_modules/vite/bin/vite.js"), "preview", "--port", String(port), "--strictPort", "--host", "127.0.0.1", "--base", base],
  { cwd: root, stdio: "ignore" },
);

const fehler = [];
let browser;
try {
  for (let start = Date.now(); ; ) {
    try {
      if ((await fetch(herkunft + base)).ok) break;
    } catch {
      /* Server startet noch */
    }
    if (Date.now() - start > 30000) throw new Error("vite preview antwortet nicht");
    await new Promise((r) => setTimeout(r, 200));
  }

  // Der Runner hat keine Grafikkarte, die Karte braucht WebGL.
  browser = await chromium.launch({ channel: "chrome", args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  const seite = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  seite.on("pageerror", (e) => fehler.push(`Laufzeitfehler: ${e.message.slice(0, 200)}`));
  // `vite preview` beantwortet eine fehlende Datei mit index.html und 200.
  // Eine eigene Datei, die als HTML kommt, obwohl sie nicht die Seite ist, fehlt also.
  seite.on("response", (r) => {
    if (!r.url().startsWith(herkunft + base)) return;
    const pfad = r.url().slice(herkunft.length);
    if (r.status() >= 400) fehler.push(`${r.status()} ${pfad}`);
    else if (r.request().resourceType() !== "document" && (r.headers()["content-type"] ?? "").includes("text/html")) fehler.push(`fehlt: ${pfad}`);
  });

  await seite.goto(herkunft + base, { waitUntil: "load", timeout: 30000 });
  for (const [was, selektor] of [["Kopf", "header h1"], ["Betreiberzeile", ".betreiberzeile"], ["Zeichenfläche der Karte", "canvas"]]) {
    await seite.waitForSelector(selektor, { state: "attached", timeout: 30000 }).catch(() => fehler.push(`${was} fehlt`));
  }

  // Fehlt schon der Rahmen, sagt der Ladezustand nichts mehr.
  if (!fehler.length) {
    const start = Date.now();
    const steht = await seite
      .waitForFunction(() => !document.body.innerText.includes("Karte wird geladen"), null, { timeout: 45000 })
      .then(() => true, () => false);
    console.log(steht ? `Karte steht nach ${Math.round((Date.now() - start) / 1000)} s` : "Hinweis: Karte lädt nach 45 s noch (nicht gewertet)");
  }
} finally {
  await browser?.close();
  server.kill();
}

for (const f of [...new Set(fehler)].slice(0, 8)) console.log(`    ${f}`);
console.log(fehler.length ? "Rauchtest: auffällig" : "Rauchtest: unauffällig");
process.exit(fehler.length ? 1 : 0);
