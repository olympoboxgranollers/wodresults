// Se ejecuta en GitHub Actions cada media hora (ver .github/workflows/pizarra.yml).
// Lee la hoja de Google "Olympo Box · Entrenamientos para la pizarra" y publica en la app (Firestore)
// los entrenamientos de HOY y de MAÑANA: warm up, fuerza/halterofilia y WOD de cada clase.
//
// La hoja tiene el mismo formato que la planificación del box:
// - Una pestaña por semana con el lunes de nombre ("28/12").
// - En la fila 1 los días (LUNES, MARTES…); cada día en su columna.
// - Arriba la clase de CrossFit (WOD): WARM UP · HALTERO / STRENGTH / GYMNASTICS · 💥WOD💥
// - Debajo, bloques que empiezan con el nombre de la clase (FUNCIONAL, MASTERS, HYROX, CROSSBEGINNERS)
//   con sus apartados: WARM UP · FUERZA / 🌀fuerza funcional🌀 / 🌀funcional core🌀 · WOD / 🌀funcional wod🌀
// - Solo se sube un día cuando cambia en la hoja. Así, si el coach corrige el WOD desde Publicar
//   en el móvil, la hoja no lo pisa hasta que se vuelva a cambiar ese día.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ExcelJS from "exceljs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

// La hoja tiene que estar compartida como "Cualquier persona con el enlace: Lector"
const HOJA = (process.env.PIZARRA_HOJA || "1bPp1Pt1Ny9E4Vy7Pzhrtn3qeh2qnXoBM7RPq0QAIQN4").trim();
const ZONA = "Europe/Madrid";
const PRUEBA = process.env.PRUEBA === "true";

let cuenta;
try { cuenta = JSON.parse((process.env.FIREBASE_SERVICE_ACCOUNT || "").trim()); }
catch { console.error("Falta o está mal el secreto FIREBASE_SERVICE_ACCOUNT (tiene que ser el JSON entero de la clave)."); process.exit(1); }
initializeApp({ credential: cert(cuenta) });
const db = getFirestore();

// ---------- Fechas (hora de España) ----------
const fechaEn = (d) => new Intl.DateTimeFormat("sv-SE", { timeZone: ZONA }).format(d);   // "2026-12-31"
const ahora = process.env.PIZARRA_HOY ? new Date(process.env.PIZARRA_HOY + "T09:00:00Z") : new Date();   // PIZARRA_HOY: solo para pruebas
const HOY = fechaEn(ahora);
const MANANA = fechaEn(new Date(ahora.getTime() + 24 * 3600 * 1000));
const DIAS = new Set([HOY, MANANA]);

// ---------- Detección de los ejercicios del EMOM: la misma que usa la app (se copia de comun.js) ----------
let detectarEjerciciosEmom = () => ({ ejercicios: [], rondas: 0 });
try {
  const src = readFileSync(new URL("./comun.js", import.meta.url), "utf8");
  const ini = src.indexOf("export const EJERCICIOS = ["), fin = src.indexOf("// Lo que se guarda en la ficha del socio");
  if (ini < 0 || fin < 0) throw new Error("no encuentro el trozo del EMOM en comun.js");
  const codigo = src.slice(ini, fin).replace(/^export\s+/gm, "") + "\n;({ detectarEjerciciosEmom })";
  detectarEjerciciosEmom = vm.runInNewContext(codigo, {}).detectarEjerciciosEmom;
} catch (e) { console.log(`Aviso: sin detección de ejercicios del EMOM (${e.message})`); }

// ---------- Reconocer los títulos de la hoja ----------
const norm = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
const DIAS_SEMANA = { lunes: 0, martes: 1, miercoles: 2, jueves: 3, viernes: 4, sabado: 5, domingo: 6 };
const BLOQUE_CLASE = { funcional: "funcional", masters: "masters", master: "masters", hyrox: "hyrox", crossbeginners: "crossbeginners", beginners: "crossbeginners", crossfit: "wod" };
const NOMBRES = { wod: "WOD", funcional: "Funcional", crossbeginners: "Crossbeginners", hyrox: "Hyrox", masters: "Masters" };
const T_WARM = new Set(["warmup", "calentamiento"]);
const T_FUERZA = new Set(["strength", "fuerza", "haltero", "halterofilia", "halterotecnica", "tecnica", "gymnastics", "gimnasticos", "fuerzafuncional", "funcionalcore", "core", "skill", "skills"]);
const T_WOD = new Set(["wod", "funcionalwod", "metcon"]);

// Cómo se puntúa, a partir de la primera línea del WOD
function tipoDe(lineas) {
  const p = (lineas[0] || "").toLowerCase();
  if (/amrap/.test(p)) return "rondas";
  if (/\be?\d*\s*x?\s*mom\b|emom/.test(p)) return "emom";
  if (/for\s*time|rft|\btc\b|time\s*cap/.test(p)) return "tiempo";
  if (/\b(1\s*rm|rm|max\s*load)\b/.test(p)) return "kg";
  return "tiempo";
}
// Una línea de la hoja: sin los * de las notas y sin espacios de más
const limpia = (l) => String(l || "").replace(/^\s*\*+\s*|\s*\*+\s*$/g, "").replace(/\s+/g, " ").trim();
const aTexto = (lineas, max) => lineas.join("\n").toUpperCase().slice(0, max);
function celda(c) {
  const v = c?.value;
  if (v == null) return "";
  if (typeof v === "object") {
    if (v.richText) return v.richText.map((r) => r.text).join("");
    if (v.text != null) return String(v.text);
    if (v.result != null) return String(v.result);
    if (v instanceof Date) return "";
  }
  return String(v);
}

// Lunes de la semana a partir del nombre de la pestaña ("28/12"); el año, el más cercano a hoy
function lunesDe(nombre) {
  // Al exportar, Google puede cambiar "28/12" por "28_12", "28-12", "2812"…
  const m = String(nombre).match(/(\d{1,2})\s*(?:[^\d\s]\s*|\s+)(\d{1,2})/) || String(nombre).match(/(?:^|\D)(\d{2})(\d{2})(?:\D|$)/);
  if (!m) return null;
  const d = +m[1], mes = +m[2];
  if (!(d >= 1 && d <= 31 && mes >= 1 && mes <= 12)) return null;
  const y = +HOY.slice(0, 4), base = Date.parse(HOY + "T12:00:00Z");
  return [y - 1, y, y + 1].map((a) => Date.UTC(a, mes - 1, d, 12)).sort((a, b) => Math.abs(a - base) - Math.abs(b - base))[0];
}
const isoDe = (ms) => new Date(ms).toISOString().slice(0, 10);

// Lee una pestaña de semana -> { "2026-12-28_wod": { calentamiento:[], fuerza:[], descripcion:[], tituloFuerza } }
function leerSemana(ws, lunes) {
  const fuera = {};
  const cab = ws.getRow(1);
  for (let c = 1; c <= ws.columnCount; c++) {
    const dia = DIAS_SEMANA[norm(celda(cab.getCell(c)))];
    if (dia === undefined) continue;
    const fecha = isoDe(lunes + dia * 86400000);
    if (!DIAS.has(fecha)) continue;
    let clase = "wod", apartado = null;
    for (let r = 2; r <= ws.rowCount; r++) {
      for (const bruta of celda(ws.getRow(r).getCell(c)).split("\n")) {
        const linea = limpia(bruta), n = norm(linea);
        if (!n) continue;
        if (BLOQUE_CLASE[n]) { clase = BLOQUE_CLASE[n]; apartado = null; continue; }
        const id = `${fecha}_${clase}`;
        const e = (fuera[id] ||= { clase, fecha, calentamiento: [], fuerza: [], descripcion: [], tituloFuerza: "" });
        if (T_WARM.has(n)) { apartado = "calentamiento"; continue; }
        if (T_FUERZA.has(n)) { apartado = "fuerza"; if (!e.tituloFuerza) e.tituloFuerza = n.startsWith("haltero") || n === "tecnica" ? "Halterofilia" : "Fuerza"; continue; }
        if (T_WOD.has(n)) { apartado = "descripcion"; continue; }
        if (apartado) e[apartado].push(linea);
      }
    }
  }
  return fuera;
}

async function principal() {
  const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(HOJA)}/export?format=xlsx`;
  const r = await fetch(url, { redirect: "follow" });
  const datos = Buffer.from(await r.arrayBuffer());
  if (!r.ok || datos.subarray(0, 2).toString() !== "PK") {
    console.error(`No puedo leer la hoja (HTTP ${r.status}). Comprueba que está compartida como "Cualquier persona con el enlace: Lector".`);
    process.exit(1);
  }
  const libro = new ExcelJS.Workbook();
  await libro.xlsx.load(datos);

  // Solo las pestañas de las semanas de hoy y de mañana
  const dias = {};
  console.log(`Pestañas de la hoja: ${libro.worksheets.map((w) => `"${w.name}"`).join(", ")}`);
  for (const ws of libro.worksheets) {
    const lunes = lunesDe(ws.name);
    if (lunes == null) continue;
    const domingo = isoDe(lunes + 6 * 86400000), lun = isoDe(lunes);
    if (![...DIAS].some((d) => d >= lun && d <= domingo)) continue;
    const leido = leerSemana(ws, lunes);
    console.log(`Semana "${ws.name}" (lunes ${lun}): ${Object.keys(leido).join(", ") || "nada para hoy ni mañana"}`);
    Object.assign(dias, leido);
  }
  if (!Object.keys(dias).length) console.log(`No he encontrado nada para hoy (${HOY}) ni mañana (${MANANA}). ¿Está la pestaña de esta semana con el lunes de nombre y los días en la fila 1?`);

  // Lo que ya se subió (huella de cada día y clase), para no pisar cambios hechos desde el móvil
  const refEstado = db.doc("privado/pizarra");
  const antes = (await refEstado.get()).data()?.huellas || {};
  const huellas = {};
  let subidos = 0, iguales = 0;

  for (const [id, e] of Object.entries(dias)) {
    const descripcion = aTexto(e.descripcion, 1000);
    const calentamiento = aTexto(e.calentamiento, 600);
    const fuerza = e.clase === "hyrox" ? "" : aTexto(e.fuerza, 600);
    if (!descripcion && !calentamiento && !fuerza) continue;   // día sin nada escrito
    const tipo = tipoDe(e.descripcion);
    const doc = {
      nombre: `${NOMBRES[e.clase]} del día`, tipo, descripcion,
      ...(calentamiento ? { calentamiento } : {}),
      ...(fuerza ? { fuerza } : {}),
      ...(e.clase !== "funcional" && fuerza && e.tituloFuerza === "Halterofilia" ? { tituloFuerza: "Halterofilia" } : {}),
    };
    if (tipo === "emom") {
      const d = detectarEjerciciosEmom(descripcion);
      if (d.rondas >= 1 && d.rondas <= 99) doc.rondas = d.rondas;
      if (d.ejercicios.length) doc.ejerciciosEmom = d.ejercicios;
    }
    const huella = createHash("sha256").update(JSON.stringify(doc)).digest("hex").slice(0, 16);
    huellas[id] = huella;
    if (antes[id] === huella) { iguales++; continue; }
    if (!PRUEBA) await db.doc(`wods/${id}`).set(doc);
    subidos++;
    console.log(`${PRUEBA ? "(prueba) " : ""}Subido ${id} (${tipo})`);
  }
  if (!PRUEBA) await refEstado.set({ huellas, revisado: new Date().toISOString() });
  console.log(`Hoy ${HOY} y mañana ${MANANA}: ${subidos} subidos, ${iguales} sin cambios.`);
}

if (process.env.PIZARRA_SIN_EJECUTAR !== "true") principal().catch((e) => { console.error(e?.message || e); process.exit(1); });
export { leerSemana, lunesDe, tipoDe, detectarEjerciciosEmom };
