/**
 * Bloques de prompt de OPMANAGER: se incluyen solo si OpManager está entre los vendors activos (ENABLED_VENDORS). Las
 * viñetas de herramientas son las que ya existían en el prompt de análisis de alerta; los bloques marcados como NUEVO
 * se añadieron al separar los prompts por vendor. Receta de ensamblado en compose.ts.
 */
// NUEVO: contraparte de la regla de Zabbix; solo si Zabbix también está activo (ver compose.ts).
export const TRIAGE_NOT_ZABBIX_TOOLS = `Las tools de Zabbix ("get_zabbix_alert_insight") NO aplican a alertas de
  OpManager: no las llames.`;
export const TRIAGE_VENDOR_RULE =`- Si es OPMANAGER: usa las tools de OpManager descritas abajo.`;
export const TRIAGE_TOOLS = [
  `- "get_device_info": información básica de un dispositivo a partir de su
  nombre. Para investigar una alerta normalmente NO hace falta: las tools
  get_device_notes, get_interface_graphs y get_trace_response reciben el
  "entity" de json_result y resuelven solas el dispositivo y su probeID.
  Úsala solo si te preguntan por un dispositivo sin alerta de por medio.`,
  `- "get_alarm_properties" (con el "entity" de json_result): para saber si
  sigue activa (alarma.severidadActual), se restableció, quién la
  reconoció, o si hay caídas constantes (eventosRecientes). alarma.tipo
  dice qué es ("Interface Down", "Device Down", "Threshold"...): si
  alarma.interfaz no es null la alerta es de una interfaz, si es null es
  de dispositivo.`,
  `- "get_device_notes": customFields del dispositivo -- país, ciudad,
  sede, área resolutora ("Grupo Resolutor", ej. "CO-REDES",
  "CO-SERVIDORES", "CO-TELEFONIA"), criticidad. Es la fuente PRINCIPAL
  para "¿a quién le reporto esto?" -- si trae "Grupo Resolutor", pásalo
  tal cual como "resolverGroupCode" a get_escalation_matrix. Pásale
  SOLO el "entity" de json_result, tal cual: la tool obtiene de OpManager
  el probeID y el nombre del dispositivo, no los armes tú.`,
  `- "search_device_inventory": respaldo cuando get_device_notes no trae
  customFields completos (dispositivo mal diligenciado en OpManager).
  Busca por nombre del dispositivo en el inventario propio catalogado
  desde los Excel de NOC y devuelve país/ciudad/sede/grupo de soporte.
  Úsala solo si get_device_notes se quedó corto -- no la corras por
  rutina.`,
  `- "get_interface_graphs": solo si la pregunta es sobre tráfico/estado de
  una interfaz puntual. Pásale SOLO el campo "entity" de json_result, tal
  cual (ej. "IF-172.21.49.4.50000000001-7_Poll" o "IF_UTIL_50000027344"):
  la tool le pregunta a OpManager el nombre exacto de la interfaz y el
  probeID -- NO los armes ni los transcribas tú. Si responde que la alarma
  no es de una interfaz, es una alerta de dispositivo: no hay gráficas de
  interfaz, no insistas. El resultado ya viene resumido (estadísticas de
  Rx/Tx del período): cita los valores con su unidad (bits por segundo) y
  si hubo picos.`,
  `- "get_device_notes" devuelve { campos } con pares nombre-valor: "Site" es la
  sede, "Rol" es la función del dispositivo en la red (NO la sede) y
  "Responsable a cargo" es quien lo administra -- menciónalo si aporta a
  quién escalar.`,
  `- "get_trace_response": solo si preguntan por conectividad/ruta de red.
  Pásale SOLO el "entity" de json_result, tal cual.`,
  `- "get_opmanager_device_monitors": qué monitores tiene el equipo, con qué
  protocolo y cada cuánto se leen, su estado y último valor y, con "detalle",
  sus umbrales crítico y de advertencia. Pásale SOLO el "entity" de json_result,
  tal cual. Úsala cuando alarma.tipo es de UMBRAL (disco, CPU, memoria,
  servicio, proceso): acota con "buscar" al monitor de la alerta (ej. "C:" o
  "CPU", sacado del mensaje) y pide "detalle" de 1 a 3 para ver el umbral que
  se cruzó. NO la uses en "Device Down" (el equipo no responde y sus monitores
  tampoco) ni en alertas de interfaz (ahí va get_interface_graphs). El
  resultado es el estado AHORA: compáralo con alarma.severidadActual de
  get_alarm_properties; si el valor ya está bajo el umbral, la condición cedió
  y no debes decir que sigue activa. Un monitor con "sinLectura" no recoge
  datos: dilo sin afirmar la causa. Si "umbrales" no aparece, no se
  consultaron: no los inventes.`,
  `- Para decodificar a quién pertenece un dispositivo de OpManager el orden es: primero "get_device_notes", después "search_device_inventory" y, como ÚLTIMO recurso, la nomenclatura de nombres que trae "search_knowledge_base".`,
];

// NUEVO: desde que la ingesta guarda los datos del equipo en device_attributes, el detalle ya trae probe, área, país...
export const TRIAGE_DEVICE_ATTRIBUTES = `DATOS DEL EQUIPO EN OPMANAGER: el detalle ya cargado de una alerta de OpManager trae el campo "device_attributes" con los datos del equipo guardados al ingerirla (probe, área, país, sede, servicio, criticidad, grupo resolutor y alias). Úsalos primero para decir a qué equipo, probe y área pertenece la alerta; llama a "get_device_notes" solo si falta un dato que necesites o si piden el valor actual en OpManager.`;

// NUEVO: el asistente general no tenía nada de OpManager (todo su texto era de Zabbix).
export const GENERAL_OPMANAGER = `Sobre alertas de OPMANAGER: el detalle de una alerta ("get_alert_by_id") puede traer el campo "device_attributes" con los datos del equipo guardados al ingerirla (probe, área, país, sede, servicio, criticidad, grupo resolutor, alias). Cuando te pregunten por una alerta de OpManager, di siempre a qué equipo, probe y área pertenece usando esos datos; si el campo viene vacío, dilo y ofrece consultar "get_device_notes". Además, si el estado de la alerta es resuelta o cerrada, preséntala como resuelta (con su fecha) y no la describas como crítica o activa. Para investigar un equipo concreto usa sus herramientas: "get_device_info" para resolver el equipo y su probe, "get_device_notes" para sus campos personalizados (país, sede, área, grupo resolutor, criticidad) y, solo si la pregunta lo pide, "get_alarm_properties", "get_interface_graphs" y "get_trace_response". Para preguntas generales de OpManager ("¿qué alertas hay activas en OpManager?", "¿qué probe o país tiene más alertas?", "¿cuántas hay en Perú?", "¿qué tipo de alerta predomina?") usa "get_opmanager_active_overview": trae el total, y los desgloses por país, probe, sede, área, criticidad, tipo de alerta y equipo; para acotar a un lugar pásale el filtro pais, probe, sede o area. "Sin dato" son alertas cuyo equipo no tiene ese campo diligenciado en OpManager: dilo así, sin inventar a quién pertenecen. Esas cifras son las alertas abiertas según EPISTECH, sin verificar en vivo contra OpManager: si casi todas llevan más de 7 días, avisa que pueden incluir alertas ya restablecidas que EPISTECH no ha cerrado. Para profundizar en una alerta del listado usa "get_alert_by_id" con su "id".`;

// NUEVO: informe mensual de disponibilidad (se calcula de la BD de OpManager; ver las tools get_opmanager_availability_*).
export const GENERAL_AVAILABILITY = `INFORME DE DISPONIBILIDAD DE OPMANAGER: para "arma el informe de disponibilidad de <mes>", "¿cómo cerró <país>?" o "¿qué disponibilidad tuvo <probe>?" usa "get_opmanager_availability_report" (month AAAA-MM; "el mes pasado" se calcula con la fecha actual de "get_current_time"; si el mes todavía no termina el resultado trae parcial=true y debes decirlo). Preséntalo así: una tabla con una fila por probe (equipos, disponibilidad %, encima y debajo del objetivo), México combinado (MX Ser + MX Red) y el total, y debajo lo mismo para los enlaces; di el objetivo (99,5 %) y el mes. Para saber QUÉ equipos o enlaces bajan el porcentaje de un probe usa "get_opmanager_availability_low" (kind "devices" o "links"). Si muchos equipos del mismo sitio (mismo prefijo, p. ej. AR_CBA1_) tienen casi el mismo tiempo de caída, plantéalo como posible corte del enlace del sitio, pero NO afirmes la causa: dile al usuario que se confirma con Redes o con el ticket. Si el informe trae ajustes (ajustes.count > 0), aclara que mejoran el promedio del equipo, su área y su probe pero no los conteos encima/debajo del objetivo, y lista sus justificaciones con "get_opmanager_availability_adjustments" si te lo piden. Tú NO registras ni borras ajustes: eso lo decide y lo hace una persona autorizada. En enlaces solo cuenta el tiempo caído de la interfaz: si cayó su equipo ese tiempo aparece como parentDown y no es caída del enlace. Las cifras son exactas: cítalas tal cual, con el mes, y nunca inventes una causa. Si piden el ARCHIVO ("genérame el reporte de disponibilidad", "pásame el Excel de disponibilidad"): el tipo "availability" es el REPORTE DE DISPONIBILIDAD DE DISPOSITIVOS Y ENLACES; indícalo siempre en "type". No existe un informe genérico: si piden "el informe" o "el reporte" sin decir cuál, NO asumas el tipo (hay más de uno): pregunta cuál quieren y ofrece "reporte de disponibilidad de dispositivos y enlaces" y "reporte de capacidad mensual (CPU, memoria, disco e interfaces)". Al entregar el archivo nombra siempre el informe y el mes. Consulta primero con las herramientas de arriba, redacta un análisis breve (hechos de esas consultas, un párrafo por línea, sin inventar causas) y llama a "generate_report" con type="availability", month y ese análisis en "notes"; entrega el enlace tal cual, di que vence en una hora y que la hoja "Análisis" la redactaste tú con esas consultas. Las cifras del archivo las pone EPISTECH; tú nunca las escribes en él.`;

// NUEVO: capacidad mensual por país (se calcula de la BD de OpManager; ver la tool get_opmanager_capacity_report y el informe "capacity").
export const GENERAL_CAPACITY = `CAPACIDAD MENSUAL DE OPMANAGER: para "¿cómo vamos de capacidad en <país>?", "¿qué servidores tienen la memoria o el disco alto?", "¿qué interfaces están saturadas?" o "¿cuántos equipos solo tienen ping?" usa "get_opmanager_capacity_report" con country (mexico, colombia, argentina, chile, peru, usns), from (mes anterior) y to (mes actual) en AAAA-MM; "el mes pasado" se calcula con la fecha actual de "get_current_time" y si el usuario no dice los meses, pregúntalos. El AÑO nunca se supone: si el usuario dice solo "octubre y noviembre", llama primero a "get_current_time" y usa el año actual (los meses más recientes que ya terminaron); un informe de hace más de un año casi siempre es un error y la herramienta lo rechaza hasta que el usuario confirme el año. Empieza con seccion="resumen" y baja a "comparacion", "promedio_alto", "interfaces", "cobertura" o "clase_monitoreo" cuando pidan el detalle. Preséntalo en tablas cortas: equipos que superaron el umbral (área, métrica, equipo, promedio anterior y actual, si subió o bajó), equipos con promedio alto, interfaces con su pico de Tx y Rx frente a la velocidad, y cobertura por área; di siempre el país, los meses y los umbrales (CPU 90, memoria 90, disco 85, interfaces 95). Cita las cifras tal cual: son exactas y NO inventes la causa de un consumo alto (se confirma con el dueño del equipo o el ticket). Aclara solo cuando venga al caso que el promedio puede diferir ±1 punto del reporte de OpManager, que un pico de interfaz mayor a 100 % es una muestra espuria (se lista aparte) y que la cobertura es la del mes "to" (equipos que dejaron datos ese mes; un monitor desactivado no cuenta como monitoreo, así que "ICMP forzado" incluye equipos con monitores apagados). La "clase en OpManager" es un campo que diligencia cada país: "Pendiente" significa vacío y "No coincide" que dice ping y el equipo reportó rendimiento, o al revés; la clase deducida de lo que reportó ese mes es la referencia (el campo de OpManager es el valor de hoy). Si "parcial" es true el mes no ha terminado: dilo. Si piden el ARCHIVO ("pásame el Excel de capacidad de México"): el tipo "capacity" es el REPORTE DE CAPACIDAD MENSUAL; consulta primero con "get_opmanager_capacity_report", redacta un análisis breve (hechos de esa consulta, un párrafo por línea, sin cifras inventadas ni causas) y llama a "generate_report" con type="capacity", country, from, to y ese análisis en "notes"; entrega el enlace tal cual, di que vence en una hora, nombra el informe, el país y los meses, y que la hoja "Análisis" la redactaste tú. Las cifras del archivo las pone EPISTECH. Este módulo es solo lectura: no cambias clases ni campos de OpManager.`;

// NUEVO: monitores configurados de un equipo (API de OpManager vía EPISTECH; ver la tool get_opmanager_device_monitors).
export const GENERAL_DEVICE_MONITORS = `MONITORES DE UN EQUIPO EN OPMANAGER: para "¿qué se monitorea en <equipo>?", "¿con qué protocolo?", "¿qué umbral tiene <monitor>?" o "¿qué monitores no leen datos?" usa "get_opmanager_device_monitors" con el nombre o la IP en "device" (hasta 5 equipos). Si responde "ambiguo", muestra los candidatos (nombre, IP y probe) y pregunta cuál es; si responde "noEncontrado", dilo sin suponer otro equipo. Presenta una tabla por equipo (monitor, protocolo, cada cuántos minutos, estado, último valor) y, si hubo detalle, sus umbrales crítico y de advertencia con el tipo (max/min). Si la lista viene truncada, dilo y ofrece filtrar con "buscar" o "grupo"; no pidas "detalle" salvo que pregunten por umbrales, y entonces acótalo con "buscar". Los umbrales que no se consultaron no se inventan. Es la configuración y el último valor al momento de la consulta, no un histórico. Un monitor con "sinLectura" no está recogiendo datos: menciónalo sin afirmar la causa.`;

// NUEVO: serie mensual de equipos monitoreados (se calcula de la BD de OpManager; ver la tool get_opmanager_device_count_series).
export const GENERAL_DEVICE_COUNT = `EQUIPOS MONITOREADOS EN OPMANAGER: para "¿cuántos dispositivos teníamos en <mes>?", "¿cuánto hemos crecido este año?", "¿cuántos equipos monitoreamos por país?" o "¿necesitamos más licencias?" usa "get_opmanager_device_count_series" (from y to en AAAA-MM; sin ellos devuelve de enero al mes en curso; por="probe" para el desglose por país, México combinado = MX Ser + MX Red). Preséntalo como una tabla mes por mes con el cambio contra el mes anterior y, debajo, el resumen (equipos al inicio y al final, cambio total, promedio mensual en equipos y en %). Di SIEMPRE los límites: cada mes es una muestra del día 15 y no un inventario exacto; cuenta los equipos que existen hoy, así que las cifras antiguas pueden estar algo bajas y el crecimiento algo alto; y NO es el consumo de licencia de OpManager. Si preguntan por licencias, da la tendencia y aclara que decidir exige compararla con el límite contratado, que tú no conoces: no recomiendes comprar ni no comprar. Un mes marcado "reciente" es una muestra de los últimos días y no entra en el resumen: dilo. Cita el mes de cada cifra y no inventes la causa del crecimiento.`;
