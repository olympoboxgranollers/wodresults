// Sincronización de clases asistidas: AimHarder → app de Olympo Box.
// Lógica pura (sin Firebase): recibe un "almacen" con lo que necesita leer y escribir,
// así se puede probar sin tocar datos reales.
//
// IMPORTANTE: el repositorio es público y los registros de GitHub Actions también.
// Aquí nunca se escriben en el registro tokens, emails ni nombres: solo números.

const ZONA = "Europe/Madrid";
export const hoyMadrid = (d = new Date()) => d.toLocaleDateString("sv-SE", { timeZone: ZONA });

// ---------- Cliente de la API de AimHarder ----------
export function crearAim({ base = "https://api.aimharder.com", fetchFn = fetch, minRestanteHora = 5, minRestanteDia = 20 } = {}) {
  let acceso = null;
  const cupo = { hora: null, dia: null, peticiones: 0 };
  const sinCupo = () => (cupo.hora !== null && cupo.hora < minRestanteHora) || (cupo.dia !== null && cupo.dia < minRestanteDia);

  async function pedir(ruta, token) {
    if (sinCupo()) { const e = new Error("SIN_CUPO"); e.sinCupo = true; throw e; }
    cupo.peticiones++;
    const r = await fetchFn(base + ruta, { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
    const h = (n) => { const v = r.headers.get(n); return v === null ? null : Number(v); };
    if (h("X-Rate-Limit-Remaining-Hour") !== null) cupo.hora = h("X-Rate-Limit-Remaining-Hour");
    if (h("X-Rate-Limit-Remaining-Day") !== null) cupo.dia = h("X-Rate-Limit-Remaining-Day");
    if (r.status === 429) { const e = new Error("LIMITE_429"); e.sinCupo = true; throw e; }
    if (r.status === 204) return { data: [], pagination: { hasMore: false } };
    const cuerpo = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(`HTTP_${r.status}`); e.status = r.status; throw e; }
    return cuerpo;
  }

  return {
    cupo,
    sinCupo,
    // Renueva la pareja de tokens con el refresh token. Devuelve el nuevo refresh token (rota en cada uso).
    async renovar(refresh) {
      const c = await pedir("/auth/tokens/refresh", refresh);
      const d = c.data || c;
      if (!d["access-token"] || !d["refresh-token"]) throw new Error("RESPUESTA_TOKEN_RARA");
      acceso = d["access-token"];
      return { refresh: d["refresh-token"], caduca: d["refresh-token-expires-at"] || null, accesoCaduca: d["access-token-expires-at"] || null };
    },
    // Todas las páginas de una lista paginada por cursor
    async todas(ruta) {
      const fuera = [];
      let cursor = "";
      for (let i = 0; i < 200; i++) {
        const sep = ruta.includes("?") ? "&" : "?";
        const c = await pedir(`${ruta}${sep}cursor=${encodeURIComponent(cursor)}`, acceso);
        fuera.push(...(c.data || []));
        if (!c.pagination?.hasMore || !c.pagination?.nextCursor) break;
        cursor = c.pagination.nextCursor;
      }
      return fuera;
    },
    // Como todas(), pero se para en cuanto un elemento cumple parar(elemento) (ese ya no se incluye).
    // Sirve para leer un historial de lo más nuevo a lo más viejo y cortar al llegar a una fecha.
    async hasta(ruta, parar) {
      const fuera = [];
      let cursor = "";
      for (let i = 0; i < 200; i++) {
        const sep = ruta.includes("?") ? "&" : "?";
        const c = await pedir(`${ruta}${sep}cursor=${encodeURIComponent(cursor)}`, acceso);
        for (const x of c.data || []) { if (parar(x)) return fuera; fuera.push(x); }
        if (!c.pagination?.hasMore || !c.pagination?.nextCursor) break;
        cursor = c.pagination.nextCursor;
      }
      return fuera;
    }
  };
}

// ---------- Clases de AimHarder que cuentan ----------
// Solo se cuentan las reservas de estas clases (por su nombre en AimHarder). Da igual mayúsculas, acentos y espacios.
// Para añadir o quitar una, cambia esta lista.
export const CLASES_QUE_CUENTAN = ["WOD", "FUNCIONAL", "MASTERS FUNCIONAL", "HIBRIDRACE", "CROSSBEGINNERS"];
const normalClase = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const CUENTAN = new Set(CLASES_QUE_CUENTAN.map(normalClase));
export const claseCuenta = (nombre) => CUENTAN.has(normalClase(nombre));

// ---------- Contar las clases (reservas) de un cliente a partir de su historial ----------
// estado = { desde, asistidas } → solo se piden las reservas con id >= desde.
// Una reserva está "decidida" cuando su día ya pasó (o se canceló); hasta entonces se vuelve a mirar.
export function contarReservas(reservas, estado, hoy) {
  let { desde = 0, asistidas = 0 } = estado || {};
  let extra = 0, pendientes = 0, proximoDia = null, todoDecidido = true;
  const dias = new Set(), cancelados = new Set();   // días con reserva (para el aviso de "última oportunidad")
  const lista = [...reservas].filter((b) => b.id >= desde).sort((a, b) => a.id - b.id);
  for (const b of lista) {
    const cancelada = !!b.cancellation_date;
    const decidida = cancelada || (b.day && b.day < hoy);
    // Cuenta cada reserva no cancelada ni en lista de espera, haya check-in o no, y solo de las clases de la lista
    const cuenta = !cancelada && b.state !== "waiting_list" && claseCuenta(b.class?.name);
    if (b.day && claseCuenta(b.class?.name)) (cuenta ? dias : cancelados).add(b.day);
    if (decidida && todoDecidido) {
      if (cuenta) asistidas++;
      desde = b.id + 1;
    } else if (decidida) {
      if (cuenta) extra++;
    } else {
      todoDecidido = false;
      pendientes++;
      // Las reservas de HOY ya cuentan (si se cancelan, en la siguiente vuelta se descuentan)
      if (b.day === hoy && cuenta) extra++;
      if (!proximoDia || b.day < proximoDia) proximoDia = b.day;
    }
  }
  return { estado: { desde, asistidas }, total: asistidas + extra, pendientes, proximoDia, dias: [...dias], cancelados: [...cancelados] };
}

// ¿Hace falta volver a mirar a este cliente?
// Cada socio se relee entero como mínimo cada 12 h (dos veces al día): así entran también
// las reservas que el coach hace desde el admin de AimHarder, que no cambian su "última reserva"
export const RELEER_HORAS = 12;
export function hayQueRevisar(est, cliente, hoy, forzado = false, ahora = new Date()) {
  if (!est || forzado) return true;
  if (String(est.revisado || "").slice(0, 10) < hoy) return true;      // como mínimo una vez al día
  const t = Date.parse(est.revisado || "");
  if (!t || ahora.getTime() - t >= RELEER_HORAS * 3600e3) return true;   // y otra vez a las 12 h
  const horas = (ahora.getTime() - t) / 3600e3;
  // Reservas aún abiertas: se pueden cancelar (o borrar desde el admin) sin que cambie su "última reserva",
  // así que se vuelven a mirar más a menudo: cada 2 h si tiene clase hoy y cada 6 h si la tiene otro día
  if (est.pendientes > 0 && est.proximoDia && est.proximoDia <= hoy && horas >= 2) return true;
  if (est.pendientes > 0 && horas >= 6) return true;
  if (est.pendientes > 0 && est.proximoDia && est.proximoDia < hoy) return true;  // ya pasó una clase pendiente
  const ultimaReserva = cliente.class_data?.reservation_date || null;
  if (ultimaReserva !== (est.ultimaReserva || null)) return true;   // ha reservado algo nuevo
  return false;
}

export const normalEmail = (e) => String(e || "").trim().toLowerCase();

// ---------- Logros de clases que le tocan a un socio ----------
// Clases que pide un logro: las de su modo automático o, si lleva "clases" en el nombre, el número del nombre
export function umbralLogro(l) {
  if (l?.clases > 0) return l.clases;
  return /clases/i.test(l?.nombre || "") ? parseInt(String(l.nombre).match(/\d+/)?.[0] || "0", 10) : 0;
}
// Puntos por cada clase reservada en AimHarder (solo las nuevas desde que se activó: el historial no da puntos)
export const PUNTOS_RESERVA = 5;
export function puntosReservas(usuario, total) {
  const base = typeof usuario?.clasesPuntuadas === "number" ? usuario.clasesPuntuadas : total;
  // Si una reserva que ya dio puntos se cancela o se borra en AimHarder, se le quita la clase y sus 5 puntos
  // (sin dejarle nunca la cartera en negativo)
  if (total < base) {
    const quitadas = base - total;
    return { nuevas: -quitadas, puntos: -Math.min(quitadas * PUNTOS_RESERVA, Math.max(0, usuario?.puntos || 0)), clasesPuntuadas: total };
  }
  const nuevas = total - base;
  return { nuevas, puntos: nuevas * PUNTOS_RESERVA, clasesPuntuadas: total };
}
export function logrosNuevos(usuario, clases, logros) {
  return logros.filter((l) => umbralLogro(l) > 0 && clases >= umbralLogro(l) && !usuario?.insignias?.[l.id]);
}

// ---------- Una ejecución completa ----------
// almacen: { leerPrivado, guardarPrivado(patch), cuentasApp(), usuarios(), logros(), actualizarUsuario(uid, datos, logrosNuevos), guardarEstado(obj) }
export async function sincronizar({ aim, almacen, semilla, semillaHash, prueba = false, maxSocios = 400, log = console.log, ahora = new Date() }) {
  const hoy = hoyMadrid(ahora);
  const priv = (await almacen.leerPrivado()) || {};
  const res = { vinculados: 0, revisados: 0, actualizados: 0, logros: 0, sinEmailEnApp: 0, clientesAim: 0, conEmail: 0, prueba, detenidoPorCupo: false, muestras: [] };

  // 1) Tokens. Si el secreto de GitHub es nuevo (lo has regenerado), manda el secreto; si no, el último guardado.
  const usarSemilla = semilla && (!priv.refresh || priv.semillaHash !== semillaHash);
  const refresh = usarSemilla ? semilla : priv.refresh;
  if (!refresh) throw new Error("FALTA_TOKEN: pon el refresh token de AimHarder en el secreto AIMHARDER_REFRESH_TOKEN");
  const t = await aim.renovar(refresh);
  // Se guarda al instante: el refresh token anterior ya no vale
  await almacen.guardarPrivado({ refresh: t.refresh, refreshCaduca: t.caduca, semillaHash, renovado: ahora.toISOString() });
  log(`Token renovado. Caduca: ${t.caduca || "?"}`);

  // 2) Clientes de AimHarder (solo usamos id, email y la fecha de su última reserva)
  const clientes = (await aim.todas("/clients")).filter((c) => !c.deactivation_date);
  res.clientesAim = clientes.length;
  const porEmail = new Map();
  for (const c of clientes) { const e = normalEmail(c.email); if (e) { porEmail.set(e, c); res.conEmail++; } }

  // 3) Cuentas de la app (email de acceso) → se emparejan por email
  const cuentas = await almacen.cuentasApp();
  const usuarios = new Map((await almacen.usuarios()).map((u) => [u.uid, u]));
  const logros = await almacen.logros();
  const pares = [];
  for (const cu of cuentas) {
    const c = porEmail.get(normalEmail(cu.email));
    if (c && usuarios.has(cu.uid)) pares.push({ uid: cu.uid, cliente: c });
  }
  res.vinculados = pares.length;
  const vinculadosUid = new Set(pares.map((p) => p.uid));
  const sinVincular = [...usuarios.values()].filter((u) => u.nombre && !vinculadosUid.has(u.uid)).map((u) => u.nombre).sort((a, b) => a.localeCompare(b, "es"));
  log(`Clientes activos en AimHarder: ${res.clientesAim} (con email: ${res.conEmail}) · socios de la app vinculados: ${res.vinculados}`);

  // 4) Historial de reservas de cada socio vinculado (primero los que hace más que no se miran)
  // Versión 2 del recuento: se cuentan reservas (antes, solo asistencias con check-in).
  // Versión 3: solo cuentan las clases de CLASES_QUE_CUENTAN. Se vuelve a leer todo el historial de cada socio
  // (poco a poco, en varias sincronizaciones) y, al recontar, no se le quitan puntos por las clases que ya no cuentan.
  const VERSION = 3;
  const estados = priv.versionConteo === VERSION ? { ...(priv.estados || {}) } : {};
  // Primero los que aún no tienen el recuento por reservas (los de más clases antes, que son los que más se notan);
  // después, los que hace más que no se miran
  const migrado = (p) => !!usuarios.get(p.uid)?.conteoV3 && !!estados[p.cliente.id];
  // Socios que el coach ha pedido recontar ya desde Logros (van los primeros)
  const forzados = new Set(almacen.leerForzados ? await almacen.leerForzados() : []);
  const hechosForzados = [];
  pares.sort((a, b) => (forzados.has(b.uid) - forzados.has(a.uid)) || (migrado(a) - migrado(b))
    || (!migrado(a) ? (usuarios.get(b.uid)?.clases || 0) - (usuarios.get(a.uid)?.clases || 0) : 0)
    || String(estados[a.cliente.id]?.revisado || "").localeCompare(String(estados[b.cliente.id]?.revisado || "")));
  let n = 0;
  for (const { uid, cliente } of pares) {
    if (prueba && n >= 3) break;
    if (n >= maxSocios) break;
    const est = estados[cliente.id];
    const usuario = usuarios.get(uid);
    if (!prueba && !hayQueRevisar(est, cliente, hoy, forzados.has(uid), ahora)) {
      // Nada nuevo en AimHarder: solo se corrige el número si en la app no coincide (sin gastar peticiones)
      // Las clases de la app = las asistidas en AimHarder + el ajuste del coach (si le dio un logro de clases a mano)
      // Si el coach fijó a mano el total (clasesFijadas), se ajusta para quedarse en ese número
      const fijado = typeof usuario.clasesFijadas === "number";
      const ajuste = fijado ? usuario.clasesFijadas - est.total : (usuario.conteoV2 ? (usuario.clasesAjuste || 0) : 0);
      const totalApp = est.total + ajuste;
      const nuevos = logrosNuevos(usuario, totalApp, logros);
      const pr = puntosReservas(usuario, est.total);
      if (usuario.clases !== totalApp || usuario.clasesAim !== est.total || nuevos.length || !usuario.aimharder || !usuario.conteoV2 || fijado || usuario.clasesPuntuadas !== pr.clasesPuntuadas) {
        await almacen.actualizarUsuario(uid, { clases: totalApp, clasesAim: est.total, clasesAjuste: ajuste, conteoV2: true, aimharder: true, clasesPuntuadas: pr.clasesPuntuadas, ...(fijado ? { clasesFijadas: null } : {}) }, nuevos, hoy, pr);
        res.actualizados++; res.logros += nuevos.length;
      }
      continue;
    }
    let reservas;
    try {
      reservas = await aim.todas(`/clients/${cliente.id}/booking-history?order=asc${est?.desde ? `&id_from=${est.desde}` : ""}`);
    } catch (e) {
      if (e.sinCupo) { res.detenidoPorCupo = true; break; }
      log(`Aviso: no se ha podido leer un historial (${e.message}).`);
      continue;
    }
    n++; res.revisados++;
    if (forzados.has(uid)) hechosForzados.push(uid);
    const r = contarReservas(reservas, est, hoy);
    if (prueba) {
      res.muestras.push({ reservasLeidas: reservas.length, clasesAsistidas: r.total, pendientes: r.pendientes });
      for (const b of reservas) { const nm = String(b.class?.name || "(sin nombre)").slice(0, 40); res.nombresClase = res.nombresClase || new Map(); res.nombresClase.set(nm, claseCuenta(nm)); }
      continue;
    }
    estados[cliente.id] = { uid, ...r.estado, total: r.total, pendientes: r.pendientes, proximoDia: r.proximoDia, ultimaReserva: cliente.class_data?.reservation_date || null, revisado: ahora.toISOString() };
    // Ajuste manual del coach: los antiguos (del recuento anterior) se quitan la primera vez
    // Si el coach fijó a mano el total (clasesFijadas), se ajusta para quedarse en ese número
    const fijado = typeof usuario.clasesFijadas === "number";
    const ajuste = fijado ? usuario.clasesFijadas - r.total : (usuario.conteoV2 ? (usuario.clasesAjuste || 0) : 0);
    const totalApp = r.total + ajuste;
    const nuevos = logrosNuevos(usuario, totalApp, logros);
    // Primer recuento con la lista de clases: se fija la base sin quitarle puntos por las clases que ya no cuentan
    const pr = usuario.conteoV3 ? puntosReservas(usuario, r.total) : { nuevas: 0, puntos: 0, clasesPuntuadas: r.total };
    // clasesAim: las reservas en AimHarder (sin ajustes), para que el coach vea de dónde sale el total
    // Días con reserva de los últimos 3 días (hoy, ayer y anteayer): la app avisa de registrar el resultado de ayer solo a quien reservó
    const limite = new Date(Date.parse(hoy + "T12:00:00Z") - 2 * 864e5).toISOString().slice(0, 10);
    const previos = (usuario.diasReservados || []).filter((d) => d >= limite && !(r.cancelados.includes(d) && !r.dias.includes(d)));
    const diasReservados = [...new Set([...previos, ...r.dias.filter((d) => d >= limite && d <= hoy)])].sort();
    const diasCambian = JSON.stringify(diasReservados) !== JSON.stringify(usuario.diasReservados || []);
    if (usuario.clases !== totalApp || usuario.clasesAim !== r.total || nuevos.length || !usuario.aimharder || !usuario.conteoV2 || !usuario.conteoV3 || fijado || usuario.clasesPuntuadas !== pr.clasesPuntuadas || diasCambian) {
      await almacen.actualizarUsuario(uid, { clases: totalApp, clasesAim: r.total, clasesAjuste: ajuste, conteoV2: true, conteoV3: true, aimharder: true, clasesPuntuadas: pr.clasesPuntuadas, diasReservados, ...(fijado ? { clasesFijadas: null } : {}) }, nuevos, hoy, pr);
      res.actualizados++; res.logros += nuevos.length;
    }
  }

  if (!prueba) await almacen.guardarPrivado({ estados, versionConteo: VERSION });
  if (!prueba && hechosForzados.length && almacen.limpiarForzados) await almacen.limpiarForzados(hechosForzados);
  res.cupo = { ...aim.cupo };
  await almacen.guardarEstado({
    ultima: ahora.toISOString(), ok: true, prueba, vinculados: res.vinculados, revisados: res.revisados, actualizados: res.actualizados, logros: res.logros,
    clientesAim: res.clientesAim, sinVincular, detenidoPorCupo: res.detenidoPorCupo,
    // Socios que aún esperan el recuento por reservas (se van haciendo en cada sincronización)
    pendientesRecuento: prueba ? null : pares.filter((p) => !estados[p.cliente.id]).length, restanteDia: aim.cupo.dia, refreshCaduca: t.caduca || null, mensaje: ""
  });
  log(`Revisados: ${res.revisados} · actualizados: ${res.actualizados} · logros dados: ${res.logros} · peticiones: ${aim.cupo.peticiones} · cupo restante hoy: ${aim.cupo.dia ?? "?"}${res.detenidoPorCupo ? " · parado para no pasar el límite (sigue en la próxima sincronización)" : ""}`);
  if (prueba) res.muestras.forEach((m, i) => log(`Prueba · socio ${i + 1}: ${m.reservasLeidas} reservas leídas → ${m.clasesAsistidas} clases contadas (${m.pendientes} por venir)`));
  // Nombres de clase vistos (no son datos personales): para comprobar que la lista CLASES_QUE_CUENTAN está bien escrita
  if (prueba && res.nombresClase) for (const [nm, si] of [...res.nombresClase].sort()) log(`Prueba · clase "${nm}": ${si ? "cuenta" : "NO cuenta"}`);
  if (res.nombresClase) res.nombresClase = Object.fromEntries(res.nombresClase);
  return res;
}
