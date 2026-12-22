/**
 * Cliente hacia los endpoints de eventos/alertas que ya expone
 * EpistechBackend (mismo servidor Docker, red compartida `net_container`
 * -- ver EPISTECH/docker-compose.yml, servicio "backend" / container_name
 * "epistech-backend", con GUION).
 *
 * mcp-server NO le habla directo a la tabla `alerts` -- reusa la ruta que
 * ya existe (EpistechBackend/routes/events.route.js), que es la fuente
 * centralizada de alertas discriminadas por vendor (Zabbix/OpManager/
 * etc), con el estado/historial ya resueltos. Mismo patrón que
 * tools/opmanager.js.
 */
import { internalAuthHeaders } from "../auth/internalToken.js";

const EPISTECH_BACKEND_URL = process.env.EPISTECH_BACKEND_URL || "http://epistech-backend:4000";

async function getFromEpistech(path, { timeoutMs } = {}) {
  const url = `${EPISTECH_BACKEND_URL}${path}`;

  let res;
  try {
    res = await fetch(url, {
      headers: internalAuthHeaders(),
      // Sin tope, una consulta lenta a Zabbix dejaría colgado el chat; con tope falla con un error claro.
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
  } catch (networkError) {
    if (networkError.name === "TimeoutError") {
      throw new Error(`EpistechBackend ${path} no respondió en ${Math.round(timeoutMs / 1000)} s (Zabbix lento o sin respuesta).`);
    }
    // Ver tools/opmanager.js -- mismo motivo para envolver el error acá.
    throw new Error(
      `No se pudo conectar a EpistechBackend en ${url} -- ${networkError.cause?.code || networkError.message}. ` +
        `Verifica que el contenedor "epistech-backend" esté arriba y en la misma red Docker (net_container).`
    );
  }

  // Se lee como texto primero: una ruta que no existe en la versión desplegada de EPISTECH responde con la página
  // HTML de error de Express, y res.json() fallaría con un "Unexpected token <" que no dice qué pasó.
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(
      `EpistechBackend ${path} respondió ${res.status} con algo que no es JSON (${text.replace(/\s+/g, " ").slice(0, 80)}). ` +
        `Si es un 404, esa ruta no existe en la versión de EPISTECH desplegada: falta actualizar y reconstruir el backend.`
    );
  }

  if (!res.ok) {
    throw new Error(`EpistechBackend ${path} respondió ${res.status}: ${JSON.stringify(json)}`);
  }

  return json;
}

/**
 * Trae una alerta por su ID INTERNO (alerts.id -- el autoincremental de
 * Epistech, NO el alert_id del vendor) desde la tabla centralizada
 * `alerts`. Ya viene con vendor_name, status_name/status_color, el
 * historial de transiciones (status_history) y el JSON crudo del vendor
 * (json_result), que trae los identificadores que piden las demás tools
 * (probeid, entity, elementid, source, etc).
 */
export async function getAlertById({ alertId }) {
  const json = await getFromEpistech(`/api/events/getEvent/${alertId}`);
  // El controlador envuelve la respuesta en { response: { event: {...} } }
  // (ver utils/response.js + eventsService.getEventById) -- se devuelve
  // ya desenvuelto para no obligar al modelo a navegar el envoltorio.
  return json?.response?.event ?? json;
}

/**
 * Detalle enriquecido de una alerta de ZABBIX (contexto en vivo + histórico del disparador), calculado
 * por EpistechBackend (/api/insights/zabbix/alerts/:id). Recibe el id interno de la alerta (alerts.id).
 */
export async function getZabbixAlertInsight({ alertId, eventoZabbix, days }) {
  // Dos formas de identificar la alerta, NUNCA mezcladas: el id interno (alerts.id) o el "Alert ID" que el usuario
  // ve en pantalla (evento de Zabbix). Confundirlos analizaría otra alerta, por eso van por parámetros distintos.
  const hasEvent = eventoZabbix !== undefined && eventoZabbix !== null && String(eventoZabbix).trim() !== "";
  const hasInternal = alertId !== undefined && alertId !== null && String(alertId).trim() !== "";
  if (hasEvent === hasInternal) {
    throw new Error('Indica exactamente UNO: "alertId" (id interno) o "eventoZabbix" (el Alert ID que se ve en pantalla).');
  }

  const params = new URLSearchParams();
  if (days) params.set("days", String(days));
  if (hasEvent) params.set("by", "event");
  const query = params.toString() ? `?${params}` : "";
  const id = hasEvent ? eventoZabbix : alertId;

  const json = await getFromEpistech(`/api/insights/zabbix/alerts/${encodeURIComponent(String(id).trim())}${query}`, { timeoutMs: 45000 });
  return json?.response ?? json;
}

/** Resumen de las alertas activas de Zabbix (por severidad, grupo de equipos y equipo). */
export async function getZabbixActiveOverview({ limit, minSeverity }) {
  const params = new URLSearchParams();
  if (limit != null) params.set("limit", String(limit));
  if (minSeverity != null) params.set("minSeverity", String(minSeverity));
  const query = params.toString() ? `?${params}` : "";
  const json = await getFromEpistech(`/api/insights/zabbix/active${query}`, { timeoutMs: 45000 });
  return json?.response ?? json;
}

/**
 * Resumen de las alertas ABIERTAS de OpManager (por país, probe, sede, área, criticidad, tipo y equipo), calculado por
 * EpistechBackend (/api/insights/opmanager/active) a partir de los datos del equipo que guarda la ingesta. Los filtros
 * son subcadenas, sin importar mayúsculas ni tildes.
 */
export async function getOpmanagerActiveOverview({ limit, pais, probe, sede, area }) {
  const params = new URLSearchParams();
  if (limit != null) params.set("limit", String(limit));
  for (const [key, value] of Object.entries({ pais, probe, sede, area })) {
    if (value != null && String(value).trim() !== "") params.set(key, String(value).trim());
  }
  const query = params.toString() ? `?${params}` : "";
  const json = await getFromEpistech(`/api/insights/opmanager/active${query}`, { timeoutMs: 45000 });
  return json?.response ?? json;
}

/**
 * Resuelve el "Alert ID" que el usuario ve en pantalla (el número que genera el vendor) a la alerta de EPISTECH y
 * su FUENTE, deduciendo el vendor de la tabla en vez de suponerlo. Si el mismo número existe en varias fuentes,
 * devuelve todas las coincidencias para que se pregunte de cuál se trata.
 */
export async function findAlertByVendorId({ alertId }) {
  const json = await getFromEpistech(`/api/insights/alerts/lookup/${encodeURIComponent(String(alertId).trim())}`, { timeoutMs: 15000 });
  const result = json?.response ?? json;

  // Siguiente paso según la fuente: cada vendor se investiga con tools distintas.
  const nextStep = (match) => {
    const source = String(match.fuente ?? "").toLowerCase();
    if (source.includes("zabbix")) return `Usa get_zabbix_alert_insight con alertId=${match.id} (ID interno).`;
    if (source.includes("opmanager") || source.includes("manage engine")) {
      return `Usa get_alert_by_id con alertId=${match.id} (ID interno) y con su json_result las tools de OpManager.`;
    }
    return `Usa get_alert_by_id con alertId=${match.id} (ID interno) para ver su detalle.`;
  };

  return { ...result, coincidencias: (result.coincidencias ?? []).map((match) => ({ ...match, siguientePaso: nextStep(match) })) };
}

/**
 * Busca equipos de Zabbix por nombre (/api/insights/zabbix/hosts). Distingue la coincidencia EXACTA de los nombres
 * parecidos y marca como ambigua la consulta que no se puede resolver, para preguntar en vez de adivinar.
 */
export async function findZabbixHost({ name }) {
  const json = await getFromEpistech(`/api/insights/zabbix/hosts?name=${encodeURIComponent(String(name ?? "").trim())}`, { timeoutMs: 45000 });
  return json?.response ?? json;
}

/**
 * Ranking de equipos de clientes por problemas en un período (/api/insights/zabbix/noisiest). Con "equipo" indica la
 * posición de ese equipo frente al resto. La primera consulta recorre todos los equipos, por eso el plazo es largo.
 */
export async function getZabbixNoisiestHosts({ days, limit, equipo }) {
  const params = new URLSearchParams();
  if (days != null) params.set("days", String(days));
  if (limit != null) params.set("limit", String(limit));
  if (equipo) params.set("equipo", String(equipo).trim());
  const query = params.toString() ? `?${params}` : "";
  const json = await getFromEpistech(`/api/insights/zabbix/noisiest${query}`, { timeoutMs: 90000 });
  return json?.response ?? json;
}

// ---- Disponibilidad mensual de OpManager (/api/opmanager/availability/*) -----------------------------------------------------------
//
// Calculada por EpistechBackend directamente de la BD de OpManager (solo lectura). Cada consulta tarda unos segundos; el plazo es
// largo para que una BD lenta falle con un mensaje claro y no cuelgue el chat.

const AVAILABILITY_TIMEOUT_MS = 90000;

/** Arma "?a=1&b=2" con solo los valores que vienen. */
function queryString(values) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value != null && String(value).trim() !== "") params.set(key, String(value).trim());
  }
  return params.toString() ? `?${params}` : "";
}

const unwrap = (json) => json?.response ?? json;

/**
 * Informe del mes: resumen por probe, México combinado y total, más el de los enlaces. Con detalle "completo" suma el desglose por
 * área y por grupo de enlaces. Las consultas se lanzan juntas.
 */
export async function getOpmanagerAvailabilityReport({ month, probe, group, threshold, detalle }) {
  const full = detalle === "completo";
  const base = { month, probe, threshold };
  const get = async (path, values) => unwrap(await getFromEpistech(`/api/opmanager/availability/${path}${queryString(values)}`, { timeoutMs: AVAILABILITY_TIMEOUT_MS }));

  const [summary, groups, links] = await Promise.all([
    get("summary", base),
    full ? get("groups", { ...base, group }) : null,
    get("links/summary", { ...base, group }),
  ]);

  return {
    mes: summary.month,
    periodo: summary.period,
    parcial: summary.partial,
    objetivo: summary.target,
    ajustes: summary.adjustments,
    equipos: { porProbe: summary.probes, mexicoCombinado: summary.combined, total: summary.total, ...(groups ? { porArea: groups.groups } : {}) },
    enlaces: { porProbe: links.probes, total: links.total, ...(full ? { porGrupo: links.groups } : {}) },
    notas: [
      "Disponibilidad por equipo = 1 - segundos caídos / segundos del mes; el promedio de área y probe es el promedio simple de sus equipos.",
      "Los ajustes manuales (ajustes.count) mejoran el promedio de equipo, área y probe, pero NO cambian cuántos equipos están encima o debajo del objetivo: esos conteos usan la disponibilidad sin ajuste.",
      "En enlaces solo cuenta el tiempo caído de la interfaz; si cae el equipo al que pertenece, ese tiempo (parentDown) no cuenta como caída del enlace.",
      "La pertenencia a grupos se lee en vivo: si cambió desde que se envió un informe, las cifras de ese mes pueden diferir levemente.",
    ],
  };
}

/** Equipos (kind "devices") o enlaces (kind "links") por debajo del objetivo, del peor al mejor o por nombre. */
export async function getOpmanagerAvailabilityLow({ month, kind, probe, group, threshold, limit, order }) {
  const common = { month, probe, group, threshold, limit, order };
  if (kind === "links") {
    const json = unwrap(await getFromEpistech(`/api/opmanager/availability/links${queryString({ ...common, belowTarget: "true" })}`, { timeoutMs: AVAILABILITY_TIMEOUT_MS }));
    return { mes: json.month, objetivo: json.target, ajustes: json.adjustments, total: json.total, devueltos: json.returned, orden: json.order, enlaces: json.links };
  }
  const json = unwrap(await getFromEpistech(`/api/opmanager/availability/low-devices${queryString(common)}`, { timeoutMs: AVAILABILITY_TIMEOUT_MS }));
  return { mes: json.month, objetivo: json.target, ajustes: json.adjustments, total: json.total, devueltos: json.returned, orden: json.order, equipos: json.devices };
}

/**
 * Ajustes manuales registrados en un mes. Se agrupan por justificación: un corte de fibra repite el mismo texto en decenas de
 * equipos y listarlo por equipo multiplicaba el tamaño de la respuesta (y los tokens de cada mensaje) sin aportar nada.
 */
export async function getOpmanagerAvailabilityAdjustments({ month, probe }) {
  const json = unwrap(await getFromEpistech(`/api/opmanager/availability/adjustments${queryString({ month, probe })}`, { timeoutMs: AVAILABILITY_TIMEOUT_MS }));
  const byReason = new Map();
  for (const item of json.items ?? []) {
    const key = `${item.probe} ${item.justification}`;
    if (!byReason.has(key)) {
      byReason.set(key, { probe: item.probe, justificacion: item.justification, registradoPor: item.updatedBy ?? item.createdBy ?? null, equipos: [] });
    }
    byReason.get(key).equipos.push({
      equipo: item.device,
      area: item.group,
      segundosAjustados: item.adjustSeconds,
      disponibilidadSinAjuste: item.availability,
      disponibilidadConAjuste: item.availabilityAdjusted,
    });
  }
  return { mes: json.month, totalAjustes: json.total, porJustificacion: [...byReason.values()] };
}

// ---- Informes en Excel por plantilla (/api/reports) ---------------------------------------------------------------------------------

/**
 * Pide a EpistechBackend un enlace de descarga de un informe en Excel (tipo + parámetros + análisis opcional). El archivo lo arma
 * EpistechBackend con su plantilla y las cifras de sus endpoints: aquí solo se pide el enlace y se entrega, nunca se escriben cifras.
 */
export async function createReportLink({ type, params, notes, anioConfirmado }) {
  assertPlausibleMonths([params?.month, params?.from, params?.to], anioConfirmado);
  const path = `/api/reports/excel/${encodeURIComponent(String(type).trim())}/link`;
  const url = `${EPISTECH_BACKEND_URL}${path}`;
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...internalAuthHeaders() },
      body: JSON.stringify({ params, notes }),
      signal: AbortSignal.timeout(30000),
    });
  } catch (networkError) {
    throw new Error(`No se pudo conectar a EpistechBackend en ${url} -- ${networkError.cause?.code || networkError.message}.`);
  }
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    // 400/404 traen en "details" qué falta o qué tipos existen: se muestra tal cual para que el modelo corrija el pedido.
    throw new Error(`EpistechBackend ${path} respondió ${res.status}: ${typeof json?.details === "string" ? json.details : JSON.stringify(json)}`);
  }
  return json?.response ?? json;
}

/**
 * Serie mensual de EQUIPOS MONITOREADOS de OpManager (de enero al mes pedido, por defecto el año en curso). Cada mes es una muestra del
 * dia 15 (equipos con datos de disponibilidad): sirve para ver la tendencia y el crecimiento, no es el consumo de licencia.
 * Con por="probe" cada mes trae el desglose por probe (y Mexico combinado).
 */
export async function getOpmanagerDeviceCountSeries({ from, to, probe, por }) {
  const json = unwrap(await getFromEpistech(`/api/opmanager/inventory/device-count${queryString({ from, to, probe })}`, { timeoutMs: AVAILABILITY_TIMEOUT_MS }));
  const withProbes = por === "probe";
  const s = json.summary;
  return {
    desde: json.from,
    hasta: json.to,
    probe: json.probe,
    muestreo: json.sampling,
    meses: json.months.map((m) => ({
      mes: m.month,
      equipos: m.total,
      ...(m.recent ? { reciente: true } : {}),
      ...(m.variation ? { cambioVsMesAnterior: m.variation.change, cambioPct: m.variation.changePct } : {}),
      ...(withProbes && m.byProbe ? { porProbe: m.byProbe.map((p) => ({ probe: p.probe, equipos: p.devices })), mexicoCombinado: m.combined?.[0]?.devices ?? null } : {}),
      ...(m.note ? { nota: m.note } : {}),
    })),
    resumen: s
      ? {
          desde: s.from,
          hasta: s.to,
          equiposAlInicio: s.start,
          equiposAlFinal: s.end,
          cambio: s.change,
          cambioPct: s.changePct,
          promedioMensualEquipos: s.averageMonthlyChange,
          promedioMensualPct: s.averageMonthlyPct,
          promedioCompuestoMensualPct: s.compoundMonthlyPct,
          mesesUsados: s.monthsUsed,
        }
      : null,
    notas: json.notes,
  };
}

/**
 * MONITORES de uno o varios equipos de OpManager (API de OpManager, solo lectura): que se mide, protocolo, intervalo, estado, ultimo valor
 * y, con "detalle", los umbrales. EPISTECH resuelve el equipo por nombre o IP y resume la respuesta; aqui solo se pasan los parametros.
 */
export async function getOpmanagerDeviceMonitors({ device, name, eeProbeID, grupo, buscar, soloProblemas, limit, detalle }) {
  const json = unwrap(
    await getFromEpistech(`/api/opmanager/device-monitors${queryString({ device, name, eeProbeID, grupo, buscar, soloProblemas, limit, detalle })}`, {
      timeoutMs: DEVICE_MONITORS_TIMEOUT_MS,
    })
  );
  return json;
}

// Cada equipo pide su lista de monitores a la API de OpManager y, con "detalle", hasta 25 umbrales (3 a la vez): puede tardar.
const DEVICE_MONITORS_TIMEOUT_MS = 90000;

// Un mes de hace más de 18 meses casi siempre es un año mal supuesto por el modelo (pidió "octubre" y puso 2023). OpManager sí
// conserva esos datos, así que EPISTECH no lo rechaza: se frena aquí y se obliga a confirmar el año con el usuario.
const MAX_MONTHS_BACK = 18;
function assertPlausibleMonths(months, confirmed) {
  if (confirmed) return;
  const now = new Date();
  const current = now.getUTCFullYear() * 12 + now.getUTCMonth();
  for (const month of months) {
    const m = /^(\d{4})-(\d{2})$/.exec(String(month ?? ""));
    if (!m) continue;
    if (current - (Number(m[1]) * 12 + Number(m[2]) - 1) > MAX_MONTHS_BACK) {
      throw new Error(
        `El mes ${month} es de hace más de ${MAX_MONTHS_BACK} meses (hoy es ${now.toISOString().slice(0, 10)}). Casi seguro el año está mal: pregúntale al usuario de qué año quiere el informe. Solo si él lo confirma de forma explícita, vuelve a llamar con anioConfirmado=true.`
      );
    }
  }
}

// ---- Capacidad mensual de OpManager (/api/opmanager/capacity/*) -------------------------------------------------------------------
// CPU, memoria y disco por equipo, interfaces saturadas y cobertura de monitoreo, calculados por EpistechBackend de la BD de OpManager
// (solo lectura). Cada consulta tarda unos segundos; el resumen lanza varias.

const CAPACITY_TIMEOUT_MS = 120000;
const CAPACITY_SECTIONS = ["resumen", "comparacion", "promedio_alto", "interfaces", "cobertura", "clase_monitoreo"];

const capacityStatusCounts = (rows) => {
  const out = { aumentaron: 0, disminuyeron: 0, sinCambio: 0, sinComparacion: 0 };
  for (const row of rows) {
    if (/Increased/.test(row.status)) out.aumentaron += 1;
    else if (/Decreased/.test(row.status)) out.disminuyeron += 1;
    else if (/Unchanged/.test(row.status)) out.sinCambio += 1;
    else out.sinComparacion += 1;
  }
  return out;
};

const capacityComparisonRow = (r) => ({ area: r.area, metrica: r.metric, equipo: r.device, ip: r.ip, mesAnterior: r.prevAvg, mesActual: r.currAvg, estado: r.status });
const capacityHighRow = (r) => ({ area: r.area, metrica: r.metric, equipo: r.device, ip: r.ip, promedio: r.avg, maximo: r.max });
const capacityInterfaceRow = (r) => ({
  area: r.area,
  equipo: r.device,
  interfaz: r.interface,
  ...(r.interfaceGroup ? { grupoInterfaz: r.interfaceGroup } : {}),
  velocidadMbps: r.speedMbps,
  maxTx: r.maxTx,
  avgTx: r.avgTx,
  maxRx: r.maxRx,
  avgRx: r.avgRx,
  ...(r.note ? { observacion: r.note } : {}),
});
const capacityCoverageRow = (r) => ({ area: r.area, equipos: r.devices, conMonitoreo: r.monitored, soloIcmp: r.forcedIcmp, pendiente: r.pending, pctConMonitoreo: r.pctMonitored });

/**
 * Capacidad mensual de un país. seccion "resumen" (default) junta las cuatro vistas con sus conteos y los primeros casos de cada una; las
 * demás secciones devuelven solo esa vista con hasta `limit` filas (default 40, máximo 100).
 */
export async function getOpmanagerCapacityReport({ country, from, to, seccion, limit, cpuThreshold, memoryThreshold, diskThreshold, interfaceThreshold, highAvgThreshold, anioConfirmado }) {
  assertPlausibleMonths([from, to], anioConfirmado);
  const section = seccion ?? "resumen";
  if (!CAPACITY_SECTIONS.includes(section)) throw new Error(`Sección no válida: ${section}. Usa una de ${CAPACITY_SECTIONS.join(", ")}.`);
  const max = Math.min(Math.max(Number(limit) || 40, 1), 100);
  const top = section === "resumen" ? 10 : max;
  const get = async (path, values) => unwrap(await getFromEpistech(`/api/opmanager/capacity/${path}${queryString(values)}`, { timeoutMs: CAPACITY_TIMEOUT_MS }));
  const comparison = () => get("comparison", { country, from, to, cpuThreshold, memoryThreshold, diskThreshold });
  const highAvg = () => get("high-avg", { country, month: to, threshold: highAvgThreshold });
  const interfaces = () => get("interfaces", { country, month: to, threshold: interfaceThreshold });
  const coverage = () => get("coverage", { country, month: to });

  const shapeComparison = (d) => ({
    umbrales: d.thresholds,
    equipos: d.devices,
    filas: d.rows.length,
    porEstado: capacityStatusCounts(d.rows),
    ...(section === "resumen" ? {} : { devueltas: Math.min(d.rows.length, top) }),
    casos: d.rows.slice(0, top).map(capacityComparisonRow),
  });
  const shapeHigh = (d) => ({ umbral: d.threshold, mes: d.month, equipos: d.devices, casos: d.rows.slice(0, top).map(capacityHighRow) });
  const shapeInterfaces = (d) => ({
    umbral: d.threshold,
    mes: d.month,
    medibles: d.interfaces.measurable,
    virtualesExcluidas: d.interfaces.virtual,
    sobreUmbral: d.interfaces.over,
    picoMayorA100PorCiento: d.interfaces.spurious,
    casos: d.rows.slice(0, top).map(capacityInterfaceRow),
  });
  const shapeCoverage = (d) => ({ mes: d.month, total: d.total, sinDatosEseMes: d.noData, sinGrupoNiArea: d.unassigned, porArea: d.rows.map(capacityCoverageRow) });
  const PERIOD = (d) => ({ pais: d.country, mesAnterior: d.from, mesActual: d.to ?? d.month, parcial: d.partial });

  if (section === "comparacion") {
    const d = await comparison();
    return { pais: d.country, mesAnterior: d.from, mesActual: d.to, parcial: d.partial, ...shapeComparison(d), notas: d.notes };
  }
  if (section === "promedio_alto") {
    const d = await highAvg();
    return { pais: d.country, parcial: d.partial, ...shapeHigh(d), notas: d.notes };
  }
  if (section === "interfaces") {
    const d = await interfaces();
    return { pais: d.country, parcial: d.partial, ...shapeInterfaces(d), notas: d.notes };
  }
  if (section === "cobertura") {
    const d = await coverage();
    return { pais: d.country, ...shapeCoverage(d), notas: d.notes };
  }
  if (section === "clase_monitoreo") {
    const d = await get("class-review", { country, month: to });
    const open = d.rows.filter((r) => r.status !== "Coincide");
    return {
      pais: d.country,
      mes: d.month,
      equipos: d.devices,
      pendientes: d.pending,
      noCoinciden: d.mismatch,
      devueltos: Math.min(open.length, top),
      casos: open.slice(0, top).map((r) => ({ area: r.area, equipo: r.device, ip: r.ip, claseDeducida: r.deducedClass, claseEnOpManager: r.fieldClass, estado: r.status })),
      notas: d.notes,
    };
  }

  // resumen: las vistas se piden juntas (cada una carga el padrón del país; la BD lo aguanta)
  const [cmp, high, ifs, cov] = await Promise.all([comparison(), highAvg(), interfaces(), coverage()]);
  return {
    ...PERIOD(cmp),
    comparacion: shapeComparison(cmp),
    promedioAlto: shapeHigh(high),
    interfaces: shapeInterfaces(ifs),
    cobertura: shapeCoverage(cov),
    notas: [...cmp.notes, ...ifs.notes.slice(-1), ...cov.notes.slice(0, 2)],
  };
}
