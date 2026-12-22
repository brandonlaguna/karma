/**
 * Análisis de alertas masivas (context "massive_alerts"): el cliente adjunta las alertas de un grupo y este módulo las convierte
 * en un bloque de texto compacto para el modelo. Es código puro (sin red ni modelo) para poder probarlo.
 *
 * Qué se calcula AQUÍ y no se le pide al modelo: las horas (convertidas a la zona horaria de referencia), la ventana
 * temporal, el conteo de alertas por equipo y por sitio, y la correlación topológica (qué equipos cuelgan del mismo padre y si
 * el padre también tiene alerta). Un modelo local pequeño inventa o transpone con facilidad esos datos; calculados en código
 * son exactos, y el modelo solo los interpreta.
 */

export interface AttachedMappedLink {
  mapid?: string | number | null;
  fromnodeaddress?: string | null;
  endnodeaddress?: string | null;
  sourceifname?: string | null;
  ifname?: string | null;
  discovertype?: string | number | null;
}

export interface AttachedAlert {
  alert_id?: string | number | null;
  vendor_name?: string | null;
  message?: string | null;
  severity?: number | string | null;
  date_alert?: string | Date | null;
  deviceName?: string | null;
  isInterfaceAffected?: boolean | null;
  properties?: Record<string, unknown> | null;
  json_result?: { ipAddress?: string | null; alarmcode?: string | null; category?: string | null } | null;
  mapped?: AttachedMappedLink[] | null;
}

export const MAX_ATTACHED_ALERTS = 60;
const MAX_MAPPED_PER_ALERT = 5;
const MAX_MESSAGE_CHARS = 320;
const MAX_LISTED_RANKING = 8;

/** Zona horaria de referencia del análisis (la que usaba el flujo de n8n: GMT-5, Colombia). */
export const DEFAULT_TIME_ZONE = "America/Bogota";
export const TIME_ZONE_LABEL = "GMT-5";

export const DEFAULT_MASSIVE_REQUEST =
  "Analiza las alertas adjuntas: indica si están relacionadas entre sí, cuál es la causa raíz probable y cuál es el impacto. " +
  "Si la base de conocimiento tiene un procedimiento aplicable, incluye los pasos a seguir citando el documento.";

const OPMANAGER_SEVERITY: Record<number, string> = { 1: "Crítica", 2: "Problema", 3: "Atención", 4: "Servicio caído" };
const ZABBIX_SEVERITY: Record<number, string> = { 0: "No clasificada", 1: "Información", 2: "Advertencia", 3: "Media", 4: "Alta", 5: "Desastre" };

/** Fecha desde un valor del cliente. Un texto sin zona ("2026-11-10 02:50:29") es UTC: así guarda EPISTECH todas sus fechas. */
export function toDate(value: string | Date | null | undefined): Date | null {
  if (value == null || value === "") return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const text = String(value).trim();
  const naive = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(text);
  const date = new Date(naive ? `${text.replace(" ", "T")}Z` : text);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** "HH:mm:ss dd/MM/yyyy" en la zona horaria dada (por defecto GMT-5). */
export function formatTimestamp(value: string | Date | null | undefined, timeZone: string = DEFAULT_TIME_ZONE): string {
  const date = toDate(value);
  if (!date) return "sin hora";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `${hour}:${get("minute")}:${get("second")} ${get("day")}/${get("month")}/${get("year")}`;
}

/** "1 h 5 min 20 s" a partir de milisegundos. */
export function formatDuration(ms: number): string {
  const total = Math.max(Math.round(ms / 1000), 0);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) return `${hours} h ${minutes} min ${seconds} s`;
  if (minutes) return `${minutes} min ${seconds} s`;
  return `${seconds} s`;
}

const text = (value: unknown): string | null => {
  const clean = String(value ?? "").replace(/\s+/g, " ").trim();
  return clean === "" || clean === "-" || clean.toLowerCase() === "null" ? null : clean;
};

const severityLabel = (alert: AttachedAlert): string => {
  const number = Number(alert.severity);
  if (alert.severity == null || Number.isNaN(number)) return "sin dato";
  const vendor = String(alert.vendor_name ?? "").toLowerCase();
  const table = vendor === "zabbix" ? ZABBIX_SEVERITY : vendor === "opmanager" ? OPMANAGER_SEVERITY : {};
  return table[number] ? `${table[number]} (${number})` : String(number);
};

const prop = (alert: AttachedAlert, key: string): string | null => text(alert.properties?.[key]);
const ipOf = (alert: AttachedAlert): string | null => text(alert.json_result?.ipAddress);
const nameOf = (alert: AttachedAlert): string => text(alert.deviceName) ?? ipOf(alert) ?? "equipo sin nombre";

const countBy = <T>(items: T[], key: (item: T) => string | null): Array<[string, number]> => {
  const counts = new Map<string, number>();
  for (const item of items) {
    const value = key(item);
    if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
};

const ranking = (entries: Array<[string, number]>): string => {
  const shown = entries.slice(0, MAX_LISTED_RANKING).map(([name, count]) => `${name} (${count})`).join(", ");
  const rest = entries.length - MAX_LISTED_RANKING;
  return rest > 0 ? `${shown} y ${rest} más` : shown;
};

/** Padres topológicos: para cada alerta, los `fromnodeaddress` de las conexiones cuyo extremo es el propio equipo. */
function parentLinks(alert: AttachedAlert): AttachedMappedLink[] {
  const ip = ipOf(alert);
  const links = Array.isArray(alert.mapped) ? alert.mapped : [];
  const own = ip ? links.filter((link) => text(link.endnodeaddress) === ip) : [];
  return (own.length ? own : links).filter((link) => text(link.fromnodeaddress));
}

export interface MassiveFacts {
  total: number;
  shown: number;
  devices: number;
  window: { first: string; last: string; duration: string } | null;
  sites: Array<[string, number]>;
  countries: Array<[string, number]>;
  criticidades: Array<[string, number]>;
  vendors: Array<[string, number]>;
  perDevice: Array<[string, number]>;
  parents: Array<{ ip: string; alerts: number; alsoAlerting: string | null }>;
  withoutTopology: number;
}

/** Hechos del grupo calculados en código (ver el comentario del archivo). */
export function computeFacts(alerts: AttachedAlert[], total: number = alerts.length, timeZone: string = DEFAULT_TIME_ZONE): MassiveFacts {
  const times = alerts.map((alert) => toDate(alert.date_alert)).filter((date): date is Date => date !== null).sort((a, b) => a.getTime() - b.getTime());
  const window = times.length
    ? { first: formatTimestamp(times[0], timeZone), last: formatTimestamp(times[times.length - 1], timeZone), duration: formatDuration(times[times.length - 1].getTime() - times[0].getTime()) }
    : null;

  // Cuántas alertas cuelgan de cada padre (una alerta cuenta una vez por padre) y si el padre también tiene alerta en el grupo.
  const parentAlerts = new Map<string, number>();
  let withoutTopology = 0;
  for (const alert of alerts) {
    const parents = new Set(parentLinks(alert).map((link) => text(link.fromnodeaddress) as string));
    if (!parents.size) withoutTopology += 1;
    for (const parent of parents) parentAlerts.set(parent, (parentAlerts.get(parent) ?? 0) + 1);
  }
  const byIp = new Map(alerts.map((alert) => [ipOf(alert), nameOf(alert)] as const).filter(([ip]) => ip));
  const parents = [...parentAlerts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([ip, count]) => ({ ip, alerts: count, alsoAlerting: byIp.get(ip) ?? null }));

  return {
    total,
    shown: alerts.length,
    devices: new Set(alerts.map(nameOf)).size,
    window,
    sites: countBy(alerts, (alert) => prop(alert, "site")),
    countries: countBy(alerts, (alert) => prop(alert, "pais")),
    criticidades: countBy(alerts, (alert) => prop(alert, "criticidad")),
    vendors: countBy(alerts, (alert) => text(alert.vendor_name)?.toLowerCase() ?? null),
    perDevice: countBy(alerts, (alert) => nameOf(alert)),
    parents,
    withoutTopology,
  };
}

const alertLine = (alert: AttachedAlert, index: number, timeZone: string): string => {
  const ip = ipOf(alert);
  const fields = [
    `Alert ID ${text(alert.alert_id) ?? "sin id"}`,
    text(alert.vendor_name)?.toLowerCase() ?? "fuente sin dato",
    formatTimestamp(alert.date_alert, timeZone),
    `Severidad: ${severityLabel(alert)}`,
    `Equipo: ${nameOf(alert)}${ip ? ` (${ip})` : ""}`,
  ];
  for (const [label, key] of [["Sitio", "site"], ["País", "pais"], ["Criticidad", "criticidad"], ["Área", "area"], ["Servicio", "servicio"], ["Grupo resolutor", "grupoResolutor"]] as const) {
    const value = prop(alert, key);
    if (value) fields.push(`${label}: ${value}`);
  }
  const code = text(alert.json_result?.alarmcode);
  if (code) fields.push(`Código: ${code}`);
  if (alert.isInterfaceAffected) fields.push("afecta una interfaz");

  const message = text(alert.message) ?? "sin mensaje";
  const lines = [`[${index + 1}] ${fields.join(" | ")}`, `    Mensaje: ${message.length > MAX_MESSAGE_CHARS ? `${message.slice(0, MAX_MESSAGE_CHARS)}…` : message}`];

  const links = parentLinks(alert).slice(0, MAX_MAPPED_PER_ALERT);
  if (links.length) {
    lines.push(
      `    Topología: ${links
        .map((link) => `padre ${text(link.fromnodeaddress)}${text(link.sourceifname) || text(link.ifname) ? ` (interfaz ${text(link.sourceifname) ?? "?"} -> ${text(link.ifname) ?? "?"}${text(link.discovertype) ? `, ${text(link.discovertype)}` : ""})` : ""}`)
        .join("; ")}`
    );
  } else {
    lines.push("    Topología: sin datos de conexión (no se puede confirmar relación con otros equipos).");
  }
  return lines.join("\n");
};

/**
 * Bloque de texto con los hechos del grupo y la lista de alertas, listo para ir como mensaje de sistema. Con más de
 * MAX_ATTACHED_ALERTS alertas solo se incluyen las primeras (el resto se cuenta y se declara).
 */
export function buildAttachedAlertsBlock(alerts: AttachedAlert[] | null | undefined, options: { timeZone?: string } = {}): string {
  const list = Array.isArray(alerts) ? alerts.filter((alert) => alert && typeof alert === "object") : [];
  if (!list.length) return "";
  const timeZone = options.timeZone ?? DEFAULT_TIME_ZONE;
  const shown = [...list]
    .sort((a, b) => (toDate(a.date_alert)?.getTime() ?? Infinity) - (toDate(b.date_alert)?.getTime() ?? Infinity))
    .slice(0, MAX_ATTACHED_ALERTS);
  const facts = computeFacts(shown, list.length, timeZone);

  const head = [
    `DATOS DE LAS ALERTAS ADJUNTAS (ya calculados por el sistema; las horas están en ${TIME_ZONE_LABEL}):`,
    `- Alertas: ${facts.total}${facts.shown < facts.total ? ` (se incluyen las ${facts.shown} primeras por hora; las ${facts.total - facts.shown} restantes NO se muestran: dilo si afecta tu conclusión)` : ""}`,
    `- Equipos distintos: ${facts.devices}`,
    ...(facts.vendors.length ? [`- Fuentes: ${ranking(facts.vendors)}`] : []),
    ...(facts.window ? [`- Ventana temporal: de ${facts.window.first} a ${facts.window.last} (${TIME_ZONE_LABEL}), duración ${facts.window.duration}`] : ["- Ventana temporal: sin horas válidas"]),
    ...(facts.countries.length ? [`- Países: ${ranking(facts.countries)}`] : []),
    ...(facts.sites.length ? [`- Sitios: ${ranking(facts.sites)}`] : []),
    ...(facts.criticidades.length ? [`- Criticidad del equipo: ${ranking(facts.criticidades)}`] : []),
    `- Alertas por equipo: ${ranking(facts.perDevice)}`,
    facts.parents.length
      ? `- Equipos padre en la topología: ${facts.parents.slice(0, MAX_LISTED_RANKING).map((parent) => `${parent.ip} (de él cuelgan ${parent.alerts} alertas${parent.alsoAlerting ? `; también tiene alerta: ${parent.alsoAlerting}` : "; no aparece entre las alertas adjuntas"})`).join(", ")}`
      : "- Equipos padre en la topología: ninguno confirmado",
    ...(facts.withoutTopology ? [`- Alertas sin datos de topología: ${facts.withoutTopology}`] : []),
  ].join("\n");

  return `${head}\n\nLISTA DE ALERTAS (de la más antigua a la más reciente):\n${shown.map((alert, index) => alertLine(alert, index, timeZone)).join("\n")}`;
}
