/* Prueba: la tienda (Kevin, rol "staff") puede cambiar el precio EN el momento de la venta.
   Cubre las dos entradas (pestaña Ventas y boton "Vender" de cada producto):
   - el precio se puede escribir (con puntos de miles: "45.500" = 45500, no 45,5),
   - queda en el historial el precio vendido y, si es distinto, el de lista,
   - el catalogo (precio de la tienda online) NO cambia,
   - una actualizacion de fondo (entra una venta online) no le borra lo que escribio,
   - precio vacio / muy distinto al de lista se frena o se pide confirmar,
   - Kevin sigue sin ver costos ni KPIs financieros.
   Sin servidor aparte: levanta uno estatico propio. Correr: node tools/admin-sale-price-test.mjs
   Requiere playwright (PW_MODULES o /opt/node-tools/node_modules). */
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

const require = createRequire(process.env.PW_MODULES || "/opt/node-tools/node_modules/");
const { chromium } = require("playwright");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".webp": "image/webp", ".json": "application/json" };
const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(new URL(req.url, "http://x").pathname));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": MIME[path.extname(f)] || "application/octet-stream" });
  fs.createReadStream(f).pipe(res);
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const B = "http://127.0.0.1:" + server.address().port;

// Un producto sencillo (sin tallas/colores), publicado y con stock, para no depender de datos que cambian.
const catalogText = fs.readFileSync(ROOT + "/assets/js/products-data.js", "utf8");
const catalog = JSON.parse(catalogText.slice(catalogText.indexOf("window.STIKE_PRODUCTS = ") + "window.STIKE_PRODUCTS = ".length, catalogText.lastIndexOf(";")));
const prod = catalog.find(p => p.published !== false && !(p.sizes && p.sizes.length) && !(p.colors && p.colors.length) && p.units >= 2 && p.price >= 20000);
if (!prod) { console.log("FALLA no hay un producto sencillo con stock para probar"); process.exit(1); }
const LIST = prod.price;
const fmt = n => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
const NEW_PRICE = Math.round(LIST * 0.8 / 1000) * 1000;      // una rebaja razonable (-20 %): no debe pedir confirmacion
const NEW_TXT = fmt(NEW_PRICE);                                 // como se teclea en Colombia, con puntos de miles

const br = await chromium.launch({ executablePath: "/opt/pw-browsers/chromium" });
let fail = 0;
const t = (l, ok, extra = "") => { if (!ok) fail++; console.log((ok ? "ok    " : "FALLA ") + l + (ok ? "" : "  -> " + extra)); };

async function open(role = "staff") {
  const ctx = await br.newContext({ viewport: { width: 1300, height: 900 }, locale: "es-CO" });
  const page = await ctx.newPage();
  const errs = []; page.on("pageerror", e => errs.push(e.message));
  const puts = []; const dialogs = [];
  page._errs = errs; page._puts = puts; page._dialogs = dialogs; page._dialogAnswer = true;
  page.on("dialog", d => { dialogs.push(d.message()); d.type() === "confirm" && !page._dialogAnswer ? d.dismiss() : d.accept(); });
  await page.route("**/api/admin-login", r => r.fulfill({ json: { email: "kevin@test.com", role } }));
  await page.route("**/api/admin-health", r => r.fulfill({ json: { ok: true } }));
  await page.route("**/api/sales", r => r.fulfill({ json: [] }));
  await page.route("**/api/gh?**", async r => {
    const req = r.request(); const p = new URL(req.url()).searchParams.get("path");
    if (req.method() === "GET") {
      const f = ROOT + "/" + p;
      if (!fs.existsSync(f)) return r.fulfill({ status: 404, json: {} });
      return r.fulfill({ json: { sha: "sha-" + p, content: fs.readFileSync(f).toString("base64") } });
    }
    puts.push({ path: p, body: req.postDataJSON() });
    return r.fulfill({ json: { content: { sha: "new" }, commit: { sha: "c" } } });
  });
  await page.goto(B + "/admin.html", { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  return page;
}
const salesPut = page => page._puts.filter(p => p.path === "data/sales-log.json");
const lastSale = page => {
  const puts = salesPut(page);
  if (!puts.length) return null;
  const arr = JSON.parse(Buffer.from(puts[puts.length - 1].body.content, "base64").toString());
  return arr[arr.length - 1];
};
async function gotoVentas(page) {
  await page.locator('[data-panel="ventas"]').click();
  await page.selectOption("#sale-product", prod.slug);
  await page.waitForTimeout(200);
}
const noInvoice = page => page.uncheck("#sale-inv");

// ---------------------------------------------------------------- pestaña Ventas
{
  const page = await open();
  await gotoVentas(page);
  t("el campo de precio arranca con el precio de lista", (await page.inputValue("#sale-price")).replace(/\D/g, "") === String(LIST), await page.inputValue("#sale-price"));
  t("el campo de precio es editable para Tienda", await page.locator("#sale-price").isEditable());

  // el precio tal como se escribe en Colombia, con puntos de miles
  await page.fill("#sale-price", "");
  await page.locator("#sale-price").pressSequentially(NEW_TXT);
  t(`'${NEW_TXT}' se lee como ${NEW_PRICE} (no como decimal)`, (await page.inputValue("#sale-price")) === NEW_TXT, await page.inputValue("#sale-price"));
  const hint = await page.locator("#sale-price-hint").innerText();
  t("avisa el precio de lista y que es una rebaja", hint.includes("Precio de lista") && hint.includes(NEW_TXT) && hint.includes("−"), hint);
  t("avisa que solo cambia esta venta", /solo cambia esta venta/i.test(hint), hint);

  // una actualizacion de fondo (ej. entra una venta online) no le borra el precio ni la seleccion
  await page.evaluate(() => renderSalesTab());
  t("una actualizacion de fondo NO borra el precio escrito", (await page.inputValue("#sale-price")) === NEW_TXT, await page.inputValue("#sale-price"));
  t("ni cambia el producto elegido", (await page.inputValue("#sale-product")) === prod.slug);

  await noInvoice(page);
  await page.locator("#btn-registrar-venta").click();
  await page.waitForTimeout(900);
  const sale = lastSale(page);
  t("la venta quedo en el historial", !!sale, JSON.stringify(page._puts.map(p => p.path)));
  t(`se vendio a ${NEW_TXT} c/u`, sale && sale.unitPrice === NEW_PRICE && sale.total === NEW_PRICE, JSON.stringify(sale));
  t("queda el precio de lista para que el dueño lo vea", sale && sale.listPrice === LIST, JSON.stringify(sale));
  t("queda quien la hizo", sale && sale.admin === "kevin@test.com" && sale.source === "tienda", JSON.stringify(sale));
  t("ya NO hay aviso (la venta se hizo con un precio razonable)", page._dialogs.length === 0, page._dialogs.join("|"));

  // el catalogo no cambia: el precio de la tienda online sigue igual
  const cat = page._puts.find(p => p.path === "assets/js/products-data.js");
  const newCat = JSON.parse((s => s.slice(s.indexOf("window.STIKE_PRODUCTS = ") + 24, s.lastIndexOf(";")))(Buffer.from(cat.body.content, "base64").toString()));
  const after = newCat.find(p => p.slug === prod.slug);
  t("el precio del catalogo (tienda online) NO cambia", after.price === LIST, String(after.price));
  t("el stock si baja en 1", after.units === prod.units - 1, `${after.units} vs ${prod.units}`);

  // despues de vender, el formulario vuelve al precio de lista
  // el formulario queda listo para el siguiente cliente: sin el precio que se acaba de usar
  const afterPrice = (await page.inputValue("#sale-price")).replace(/\D/g, "");
  t("despues de vender, el campo NO conserva el precio de la venta anterior", afterPrice === "" || afterPrice === String(LIST), await page.inputValue("#sale-price"));

  // el historial la marca como "precio cambiado"
  const row = await page.locator("#sales-tbody tr").last().innerText().catch(() => "");
  const rows = await page.locator("#sales-tbody").innerText();
  t("el historial marca la venta con precio cambiado", /precio bajó/.test(rows), rows.slice(-200));
  t("sin errores JS", page._errs.length === 0, page._errs.join("|"));
  await page.close();
}

// ---- venta al precio de lista: no se anota listPrice (no hay nada que marcar)
{
  const page = await open();
  await gotoVentas(page);
  await noInvoice(page);
  await page.locator("#btn-registrar-venta").click();
  await page.waitForTimeout(900);
  const sale = lastSale(page);
  t("venta a precio de lista: unitPrice = lista", sale && sale.unitPrice === LIST, JSON.stringify(sale));
  t("venta a precio de lista: no se anota listPrice", sale && !("listPrice" in sale), JSON.stringify(sale));
  await page.close();
}

// ---- guardas contra errores de digitacion
{
  const page = await open();
  await gotoVentas(page);
  await noInvoice(page);
  await page.fill("#sale-price", "");
  await page.locator("#btn-registrar-venta").click();
  await page.waitForTimeout(500);
  t("precio vacio: avisa y no registra", page._dialogs.some(d => /Escribe el precio/i.test(d)) && page._puts.length === 0, page._dialogs.join("|") + " puts=" + page._puts.length);

  page._dialogs.length = 0; page._dialogAnswer = false;   // "Cancelar" en la confirmacion
  await page.locator("#sale-price").pressSequentially("45");
  await page.locator("#btn-registrar-venta").click();
  await page.waitForTimeout(600);
  t("precio de $45 (error de digitacion): pide confirmar", page._dialogs.some(d => /precio de lista/i.test(d) && d.includes("$45")), page._dialogs.join("|"));
  t("si Kevin cancela, no se registra ni se toca el stock", page._puts.length === 0, JSON.stringify(page._puts.map(p => p.path)));

  page._dialogs.length = 0; page._dialogAnswer = true;    // "Aceptar"
  await page.locator("#btn-registrar-venta").click();
  await page.waitForTimeout(900);
  const sale = lastSale(page);
  t("si confirma, se registra con ese precio", sale && sale.unitPrice === 45 && sale.listPrice === LIST, JSON.stringify(sale));
  await page.close();
}

// ---------------------------------------------------------------- boton "Vender" de cada producto
{
  const page = await open();
  await page.fill("#p-search", prod.n);
  await page.waitForTimeout(300);
  await page.locator(`[data-sell="${prod.slug}"]`).first().click();
  await page.waitForTimeout(300);
  t("venta rapida: precio editable y con la lista de referencia", await page.locator("#qs-price").isEditable() && (await page.locator("#qs-price-hint").innerText()).includes("Precio de lista"));
  await page.locator("#qs-price").fill("");
  await page.locator("#qs-price").pressSequentially(NEW_TXT);
  await page.fill("#qs-qty", "2");
  await page.waitForTimeout(150);
  t(`venta rapida: el total sigue el precio escrito (2 x ${NEW_TXT})`, (await page.locator("#qs-total").textContent()) === "$" + fmt(NEW_PRICE * 2), await page.locator("#qs-total").textContent());
  await page.uncheck("#qs-inv");
  await page.locator("#qs-confirm").click();
  await page.waitForTimeout(900);
  const sale = lastSale(page);
  t(`venta rapida: se guarda 2 x ${NEW_TXT} con el precio de lista`, sale && sale.qty === 2 && sale.unitPrice === NEW_PRICE && sale.total === NEW_PRICE * 2 && sale.listPrice === LIST, JSON.stringify(sale));
  t("venta rapida: sin aviso con una rebaja razonable", page._dialogs.length === 0, page._dialogs.join("|"));
  t("venta rapida: sin errores JS", page._errs.length === 0, page._errs.join("|"));
  await page.close();
}

// ---- "Registrar venta de otro producto": el precio tambien se escribe con puntos ("45.500" = 45500, no $45)
{
  const page = await open();
  await page.locator('[data-panel="ventas"]').click();
  await page.click("#offcat-open");
  await page.fill("#offcat-name", "Cadena usada");
  await page.fill("#offcat-qty", "2");
  await page.locator("#offcat-price").pressSequentially("45.500");
  await page.waitForTimeout(150);
  t("otro producto: el campo muestra 45.500", (await page.inputValue("#offcat-price")) === "45.500", await page.inputValue("#offcat-price"));
  t("otro producto: el total es 2 x 45.500 = $91.000 (no 2 x $45)", (await page.locator("#offcat-total").innerText()) === "$91.000", await page.locator("#offcat-total").innerText());
  await page.uncheck("#sale-inv");
  await page.click("#btn-registrar-offcat");
  await page.waitForTimeout(900);
  const sale = lastSale(page);
  t("otro producto: se guarda a 45500 c/u", sale && sale.unitPrice === 45500 && sale.total === 91000 && sale.offCatalog === true, JSON.stringify(sale));
  t("otro producto: no toca el catalogo ni el stock", !page._puts.some(p => p.path === "assets/js/products-data.js"));
  await page.close();
}

// ---- Kevin sigue sin ver costos ni cifras financieras
{
  const page = await open();
  await page.locator(`[data-panel="ventas"]`).click();
  const kpis = await page.locator("#sales-kpis").innerText();
  t("Tienda sigue sin ver ingresos ni ticket promedio", !/Ventas \(30d\)|Ticket promedio/i.test(kpis), kpis.replace(/\n/g, " "));
  t("Tienda sigue sin Configuración / KPIs", !(await page.locator('[data-panel="config"]').first().isVisible()) && !(await page.locator('[data-panel="kpis"]').first().isVisible()));
  await page.close();
}

await br.close();
server.close();
console.log(fail ? `\n${fail} fallaron` : "\ntodo ok");
process.exit(fail ? 1 : 0);
