// Resumen del año (recap) de cada atleta activo en AimHarder. Se ejecuta en GitHub Actions (ver .github/workflows/recap.yml).
// Lee las reservas del año de cada cliente activo y guarda sus estadísticas en Firestore (colección recapAAAA).
// La página recap.html las enseña cuando alguien escribe su nombre y apellido.
//
// - Cada resumen se guarda con una "llave" que sale del nombre (una huella, no el nombre): sin saber el nombre
//   no se puede ver, y no hay ninguna lista de socios a la vista.
// - Usa el mismo token de AimHarder que la sincronización (privado/aimharder) y nunca va a la vez que ella.
// - Si se acaba el cupo de peticiones de AimHarder, se para y sigue en la siguiente ejecución.
// - En el registro (público) nunca se escriben nombres ni emails: solo números.
import { createHash } from "node:crypto";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { crearAim, claseCuenta } from "./nucleo.mjs";

const ANIO = Number(process.env.RECAP_ANIO) || new Date().getFullYear() - (new Date().getMonth() < 6 ? 1 : 0);   // en enero: el año que acaba de terminar
const secreto = (n) => (process.env[n] || "").trim();
const semilla = secreto("AIMHARDER_REFRESH_TOKEN");
if (semilla) console.log(`::add-mask::${semilla}`);
let cuenta;
try { cuenta = JSON.parse(secreto("FIREBASE_SERVICE_ACCOUNT")); }
catch { console.error("Falta o está mal el secreto FIREBASE_SERVICE_ACCOUNT."); process.exit(1); }
initializeApp({ credential: cert(cuenta) });
const db = getFirestore();
const privadoAim = db.doc("privado/aimharder");
const progreso = db.doc(`privado/recap${ANIO}`);
const coleccion = `recap${ANIO}`;

// ---------- Nombres y llaves ----------
export const normal = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9ñ ]/g, " ").replace(/\s+/g, " ").trim();
export const llave = (t, anio = ANIO) => createHash("sha256").update(`olympo-recap|${anio}|${normal(t)}`).digest("hex").slice(0, 32);
const capital = (t) => String(t || "").trim().toLowerCase().replace(/(^|[\s-])(\p{L})/gu, (_, a, b) => a + b.toUpperCase());

// ---------- Estadísticas de un año a partir de sus reservas ----------
const VERSION = 2;   // si cambian las estadísticas, se sube y se vuelven a calcular todos
// Fecha de alta: AimHarder la puede llamar de varias formas; se usa la primera que exista
const CAMPOS_ALTA = ["registration_date", "register_date", "registered_at", "signup_date", "sign_up_date", "created_at", "creation_date", "date_created", "created", "start_date", "alta", "fecha_alta", "join_date", "joined_at"];
const fechaDe = (v) => { const m = String(v ?? "").match(/^(\d{4}-\d{2}-\d{2})/); return m ? m[1] : null; };
const altaDe = (c) => { if (c.alta && fechaDe(c.alta)) return fechaDe(c.alta); for (const k of CAMPOS_ALTA) { const f = fechaDe(c[k]) || fechaDe(c.class_data?.[k]); if (f) return f; } return null; };
const DIAS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const masVeces = (m) => [...m].sort((a, b) => b[1] - a[1])[0] || [null, 0];
const diaMs = (d) => Date.parse(d + "T12:00:00Z");
// Lunes de la semana de una fecha (para contar semanas seguidas)
const lunes = (d) => { const t = new Date(diaMs(d)); t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7)); return t.toISOString().slice(0, 10); };

export function estadisticas(reservas, anio = ANIO) {
  const validas = reservas.filter((b) => b.day?.startsWith(String(anio)) && !b.cancellation_date && b.state !== "waiting_list" && claseCuenta(b.class?.name));
  if (!validas.length) return null;
  validas.sort((a, b) => (a.day + a.time).localeCompare(b.day + b.time));
  const dias = [...new Set(validas.map((b) => b.day))].sort();
  // Racha de días seguidos
  let racha = 1, r = 1, rachaHasta = dias[0];
  for (let i = 1; i < dias.length; i++) {
    r = diaMs(dias[i]) - diaMs(dias[i - 1]) === 864e5 ? r + 1 : 1;
    if (r > racha) { racha = r; rachaHasta = dias[i]; }
  }
  // Semanas seguidas con al menos una clase
  const semanas = [...new Set(dias.map(lunes))].sort();
  let rachaSem = 1, s = 1;
  for (let i = 1; i < semanas.length; i++) { s = diaMs(semanas[i]) - diaMs(semanas[i - 1]) === 7 * 864e5 ? s + 1 : 1; rachaSem = Math.max(rachaSem, s); }
  const meses = Array(12).fill(0), porDia = new Map(), porHora = new Map(), porClase = new Map();
  for (const b of validas) {
    meses[+b.day.slice(5, 7) - 1]++;
    const wd = new Date(diaMs(b.day)).getUTCDay();
    porDia.set(wd, (porDia.get(wd) || 0) + 1);
    if (b.time) porHora.set(b.time.slice(0, 5), (porHora.get(b.time.slice(0, 5)) || 0) + 1);
    const nc = String(b.class?.name || "").trim().toUpperCase();
    porClase.set(nc, (porClase.get(nc) || 0) + 1);
  }
  const mesTop = meses.indexOf(Math.max(...meses));
  // Datos curiosos
  const hora = (b) => Number(String(b.time || "").slice(0, 2));
  const manana = validas.filter((b) => b.time && hora(b) < 10).length;
  const tarde = validas.filter((b) => b.time && hora(b) >= 17).length;
  const perfil = manana > tarde * 1.5 ? "madrugador" : tarde > manana * 1.5 ? "nocturno" : "todoterreno";
  const temprana = validas.map((b) => String(b.time || "").slice(0, 5)).filter(Boolean).sort()[0] || "";
  const sabados = validas.filter((b) => new Date(diaMs(b.day)).getUTCDay() === 6).length;
  const navidad = validas.filter((b) => b.day >= `${anio}-12-24` || b.day <= `${anio}-01-06`).length;
  let hueco = 0;   // días seguidos sin venir (entre dos clases)
  for (let i = 1; i < dias.length; i++) hueco = Math.max(hueco, Math.round((diaMs(dias[i]) - diaMs(dias[i - 1])) / 864e5) - 1);
  const semanasDelAnio = Math.max(1, Math.round((diaMs(dias[dias.length - 1]) - diaMs(dias[0])) / (7 * 864e5)) + 1);
  const [diaFav, diaFavN] = masVeces(porDia), [horaFav, horaFavN] = masVeces(porHora), [claseFav, claseFavN] = masVeces(porClase);
  return {
    clases: validas.length,
    diasDistintos: dias.length,
    racha, rachaHasta,
    semanasSeguidas: rachaSem,
    semanasConClase: semanas.length,
    meses, mesTop: MESES[mesTop], mesTopClases: meses[mesTop],
    diaFavorito: diaFav === null ? "" : DIAS[diaFav], diaFavoritoVeces: diaFavN,
    horaFavorita: horaFav || "", horaFavoritaVeces: horaFavN,
    claseFavorita: claseFav || "", claseFavoritaVeces: claseFavN,
    primera: validas[0].day, ultima: validas[validas.length - 1].day,
    horas: validas.length,                                   // 1 clase ≈ 1 hora
    kcal: validas.length * 500,                              // aproximado
    perfil, manana, tarde, temprana, sabados, navidad, hueco,
    mediaSemana: Math.round((validas.length / semanasDelAnio) * 10) / 10,
    v: VERSION,
  };
}

async function principal() {
  const prueba = process.env.PRUEBA === "true";
  const priv = (await privadoAim.get()).data() || {};
  const semillaHash = semilla ? createHash("sha256").update(semilla).digest("hex").slice(0, 16) : null;
  const refresh = semilla && (!priv.refresh || priv.semillaHash !== semillaHash) ? semilla : priv.refresh;
  if (!refresh) throw new Error("Falta el token de AimHarder.");
  const aim = crearAim();
  const prog = (await progreso.get()).data() || {};
  // Si AimHarder no deja ni empezar (sin cupo), se publica igualmente lo que ya está leído, con la lista de socios guardada
  let clientes = null, sinCupoAlEmpezar = false;
  try {
    const t = await aim.renovar(refresh);
    // El token cambia en cada uso: se guarda al momento (igual que la sincronización)
    if (t.refresh) console.log(`::add-mask::${t.refresh}`);
    const patch = { refresh: t.refresh, refreshCaduca: t.caduca, semillaHash, renovado: new Date().toISOString() };
    for (let i = 0; i < 5; i++) {
      try { await privadoAim.set(patch, { mergeFields: Object.keys(patch) }); break; }
      catch (e) { if (i === 4) throw e; await new Promise((r) => setTimeout(r, 1500 * (i + 1))); }
    }
    clientes = (await aim.todas("/clients")).filter((c) => !c.deactivation_date);
  } catch (e) {
    if (!e.sinCupo) throw e;
    sinCupoAlEmpezar = true;
    clientes = prog.clientes || [];
    console.log(`AimHarder sin cupo ahora mismo: se publica lo que ya está leído (${clientes.length} socios guardados) y se sigue en la próxima ejecución.`);
  }
  // Lista mínima de socios para poder publicar aunque AimHarder no responda (documento privado)
  const guardados = clientes.map((c) => ({ id: c.id, name: c.name || "", first_surname: c.first_surname || "", second_surname: c.second_surname || "", alta: altaDe(c) || c.alta || null }));
  const hechos = { ...(prog.hechos || {}) };   // id de cliente -> estadísticas (o null si no vino en el año)
  const altas = { ...(prog.altas || {}) };     // id de cliente -> fecha de alta (primera reserva si AimHarder no da la fecha)
  const hecho = (c) => { const h = hechos[String(c.id)]; return h === null || (h?.v === VERSION && (altaDe(c) || altas[String(c.id)])); };
  // Primero los que aún no tienen recap; después, los que lo tienen de una versión anterior (para añadir los datos nuevos)
  const pendientes = clientes.filter((c) => !hecho(c)).sort((a, b) => (String(a.id) in hechos) - (String(b.id) in hechos));
  // Solo nombres de campo (nunca valores) para saber de dónde sale la fecha de alta
  if (clientes[0]) console.log(`Campos de cliente: ${Object.keys(clientes[0]).join(", ")} · alta desde: ${CAMPOS_ALTA.find((k) => fechaDe(clientes[0][k])) || "primera reserva"}`);
  console.log(`Año ${ANIO} · clientes activos: ${clientes.length} · ya hechos: ${clientes.length - pendientes.length} · por hacer: ${pendientes.length}`);

  const corte = `${ANIO - 1}-11-01`;   // reservas hechas antes de esta fecha ya no pueden ser de este año
  let leidos = 0, parado = sinCupoAlEmpezar;
  for (const c of sinCupoAlEmpezar ? [] : pendientes) {
    if (prueba && leidos >= 3) break;
    try {
      const id = String(c.id);
      if (hechos[id]?.v !== VERSION) {
        const rs = await aim.hasta(`/clients/${c.id}/booking-history?order=desc`, (b) => String(b.booking_date || b.day || "") < corte);
        hechos[id] = estadisticas(rs);
      }
      if (hechos[id] && !altaDe(c) && !altas[id]) {
        let n = 0;   // solo la primera reserva de su historia (una petición)
        const primera = await aim.hasta(`/clients/${c.id}/booking-history?order=asc`, () => n++ >= 1);
        altas[id] = [primera[0]?.day, hechos[id].primera].filter(Boolean).sort()[0];
      }
      leidos++;
      if (leidos % 20 === 0 && !prueba) await progreso.set({ hechos, altas }, { merge: true });
    } catch (e) {
      if (e.sinCupo) { parado = true; break; }
      console.log(`Aviso: no se ha podido leer un historial (${e.message}).`);
    }
  }
  if (!prueba) await progreso.set({ hechos, altas, ...(sinCupoAlEmpezar ? {} : { clientes: guardados }), actualizado: new Date().toISOString() }, { merge: true });

  // ---------- Publicar: un documento por llave de nombre ----------
  // Se publican todos los que ya tienen datos, aunque sean de la versión anterior (les faltarán solo los datos curiosos)
  const activos = clientes.filter((c) => hechos[String(c.id)]);
  const totalBox = activos.reduce((s, c) => s + hechos[String(c.id)].clases, 0);
  const totales = activos.map((c) => hechos[String(c.id)].clases).sort((a, b) => b - a);
  const indice = [];        // para el desplegable del buscador: solo "Nombre A." y la llave
  const docs = new Map();   // llave -> lista de resúmenes (varias personas si se llaman igual)
  const pon = (texto, r) => { if (!normal(texto)) return; const k = llave(texto); const l = docs.get(k) || []; if (!l.includes(r)) l.push(r); docs.set(k, l); };
  for (const c of activos) {
    const e = hechos[String(c.id)];
    const puesto = totales.indexOf(e.clases) + 1;
    const r = { nombre: `${capital(c.name)}${c.first_surname ? " " + capital(c.first_surname).charAt(0) + "." : ""}`, ...e, puesto, de: totales.length, totalBox,
      alta: altaDe(c) || altas[String(c.id)] || null, topPct: Math.max(1, Math.ceil((puesto / totales.length) * 100)) };
    const n = normal(c.name), a1 = normal(c.first_surname), a2 = normal(c.second_surname);
    pon(`${n} ${a1} ${a2}`, r);
    indice.push({ n: r.nombre, a2: c.second_surname ? capital(c.second_surname).charAt(0) + "." : "", k: llave(`${n} ${a1} ${a2}`) });
    pon(`${n} ${a1}`, r);
    if (n.includes(" ")) pon(`${n.split(" ")[0]} ${a1}`, r);   // "José López" para "José María López"
  }
  if (prueba) { console.log(`(prueba) ${leidos} historiales leídos · se publicarían ${docs.size} llaves`); return; }
  // Si dos se verían igual ("Laura G."), se añade la inicial del segundo apellido
  const cuenta = new Map(); for (const x of indice) cuenta.set(x.n, (cuenta.get(x.n) || 0) + 1);
  const lista = [...new Map(indice.map((x) => [x.k, { n: cuenta.get(x.n) > 1 && x.a2 ? `${x.n} ${x.a2}` : x.n, k: x.k }])).values()]
    .sort((a, b) => a.n.localeCompare(b.n, "es"));
  await db.doc(`${coleccion}/indice`).set({ anio: ANIO, lista, actualizado: new Date().toISOString() });
  let lote = db.batch(), enLote = 0;
  for (const [k, lista] of docs) {
    lote.set(db.doc(`${coleccion}/${k}`), { anio: ANIO, personas: lista, actualizado: new Date().toISOString() });
    if (++enLote === 400) { await lote.commit(); lote = db.batch(); enLote = 0; }
  }
  if (enLote) await lote.commit();
  const faltan = clientes.filter((c) => !hecho(c)).length;
  console.log(`Leídos ahora: ${leidos} · con clases en ${ANIO}: ${activos.length} · publicados: ${docs.size} · faltan: ${faltan}${parado ? " · parado por el cupo de AimHarder (sigue en la próxima ejecución)" : ""}`);
}

if (process.env.RECAP_SIN_EJECUTAR !== "true") principal().catch((e) => { console.error("✗ " + (e?.message || e)); process.exit(1); });
