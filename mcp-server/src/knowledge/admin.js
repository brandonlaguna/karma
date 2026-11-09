/**
 * Administración de LECTURA de la base de conocimiento (Qdrant), para la pantalla "Conocimiento" de EPISTECH: estado de la
 * conexión, ficha de la colección, qué documentos hay (agrupados por `source`), los trozos de un documento y un probador de
 * búsqueda. Nada de aquí escribe en Qdrant.
 *
 * Se arma con dependencias inyectadas (`createKnowledgeAdmin`) para probarlo contra un Qdrant de pruebas sin tocar el real; la
 * instancia de verdad la crea routes/knowledge.routes.js con el cliente de qdrant.js.
 *
 * Reglas de este módulo:
 *  - Si Qdrant no responde, status() NO lanza: devuelve `reachable: false` con el motivo, para que la pantalla lo muestre en
 *    rojo en vez de romperse.
 *  - Nunca se devuelve una clave ni una URL con credenciales (maskUrl).
 *  - Las operaciones que dependen de la versión de Qdrant (facet, desde la 1.12) se comprueban y, si no existen, se cae a una
 *    alternativa más lenta pero equivalente.
 */

const FACET_MIN_VERSION = [1, 12, 0];
const MAX_SCROLL_POINTS = 50_000; // tope al agrupar por documento sin facet
const SCROLL_PAGE = 1000;
const MAX_FACET_HITS = 5000;
const MAX_CHUNKS_PER_DOCUMENT = 2000;
const TEXT_PREVIEW_CHARS = 700;
const STATUS_TIMEOUT_MS = 5000;

/** "1.18.0" -> [1, 18, 0]; null si no se entiende. */
export function parseVersion(version) {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(version ?? "").trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
}

/** ¿La versión de Qdrant ofrece la API facet (conteo agrupado por un campo del payload)? */
export function supportsFacet(version) {
  const parsed = parseVersion(version);
  if (!parsed) return false;
  for (let i = 0; i < 3; i++) {
    if (parsed[i] !== FACET_MIN_VERSION[i]) return parsed[i] > FACET_MIN_VERSION[i];
  }
  return true;
}

/** Solo host y puerto: una URL de conexión puede traer usuario y clave, y esto se muestra en pantalla. */
export function maskUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "(URL no válida)";
  }
}

const preview = (text, max = TEXT_PREVIEW_CHARS) => {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max)}…` : value;
};

/** [{payload:{source}}] -> [{source, chunks}] ordenado por nombre. Pura. */
export function aggregateSources(points = []) {
  const counts = new Map();
  for (const point of points) {
    const source = point?.payload?.source ?? "(sin origen)";
    counts.set(source, (counts.get(source) ?? 0) + 1);
  }
  return [...counts.entries()].map(([source, chunks]) => ({ source, chunks })).sort((a, b) => a.source.localeCompare(b.source, "es"));
}

/** Resumen de la colección de Qdrant en las palabras de la pantalla. Pura. */
export function describeCollection(info, expectedVectorSize) {
  const vectors = info?.config?.params?.vectors;
  // vectors puede ser {size, distance} (un solo vector) o un mapa por nombre; esta base usa uno solo.
  const single = vectors && typeof vectors.size === "number" ? vectors : null;
  const vectorSize = single?.size ?? null;
  const payloadSchema = info?.payload_schema ?? {};
  const optimizer = info?.optimizer_status;
  return {
    status: info?.status ?? "desconocido", // green | yellow | red | grey
    optimizerStatus: typeof optimizer === "string" ? optimizer : optimizer?.error ? `error: ${optimizer.error}` : "desconocido",
    pointsCount: info?.points_count ?? 0,
    indexedVectorsCount: info?.indexed_vectors_count ?? 0,
    segmentsCount: info?.segments_count ?? 0,
    vectorSize,
    distance: single?.distance ?? null,
    indexedPayloadFields: Object.keys(payloadSchema),
    dimensionMatches: vectorSize === null || expectedVectorSize == null ? null : vectorSize === expectedVectorSize,
  };
}

/**
 * @param {Object} deps
 * @param {Object} deps.client        cliente de Qdrant (@qdrant/js-client-rest)
 * @param {string} deps.collection    nombre de la colección
 * @param {string} deps.qdrantUrl     dirección de Qdrant (se enmascara al devolverla)
 * @param {string} [deps.apiKey]      clave de Qdrant, si ai-lab usa una (solo para consultar la versión; no se devuelve)
 * @param {Function} deps.embedText   texto -> vector (el mismo de la ingesta)
 * @param {{provider, model, vectorSize}} deps.embedding configuración de embeddings activa
 * @param {Function} [deps.fetchImpl] fetch (inyectable en pruebas)
 */
export function createKnowledgeAdmin({ client, collection, qdrantUrl, apiKey, embedText, embedding, fetchImpl = fetch }) {
  /**
   * Tapa en un mensaje de error todo lo que no debe salir en pantalla: la clave de API, la URL completa y la clave que pueda
   * venir dentro de ella. Los errores de fetch y del cliente copian la URL tal cual, y una URL de conexión puede traer
   * credenciales (http://usuario:clave@host:6333).
   */
  const redact = (value) => {
    let text = String(value ?? "");
    let urlPassword = "";
    try {
      urlPassword = new URL(qdrantUrl).password;
    } catch {
      /* URL no válida: no hay clave que sacar de ella */
    }
    for (const secret of [apiKey, qdrantUrl, urlPassword]) {
      if (secret) text = text.split(secret).join("***");
    }
    return text;
  };

  /** Versión y latencia de Qdrant (GET /). No lanza: devuelve el motivo si falla. */
  async function probeQdrant() {
    const started = Date.now();
    try {
      // Se consulta solo host y puerto (sin usuario ni clave de la URL): fetch rechaza las URL con credenciales.
      const response = await fetchImpl(`${maskUrl(qdrantUrl)}/`, {
        headers: apiKey ? { "api-key": apiKey } : {},
        signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - started;
      if (response.status === 401 || response.status === 403) {
        return { reachable: true, authRequired: true, latencyMs, error: "Qdrant exige una clave y ai-lab no la tiene o no es válida (QDRANT_API_KEY)." };
      }
      if (!response.ok) return { reachable: false, latencyMs, error: `Qdrant respondió ${response.status}` };
      const body = await response.json();
      return { reachable: true, latencyMs, version: body?.version ?? null, title: body?.title ?? null };
    } catch (error) {
      return {
        reachable: false,
        latencyMs: Date.now() - started,
        error: error?.name === "TimeoutError" ? "Qdrant no respondió a tiempo" : redact(error?.cause?.code ?? error?.message ?? "sin respuesta"),
      };
    }
  }

  async function status() {
    const probe = await probeQdrant();
    const result = {
      qdrant: {
        reachable: probe.reachable,
        url: maskUrl(qdrantUrl),
        version: probe.version ?? null,
        latencyMs: probe.latencyMs ?? null,
        // ¿ai-lab tiene una clave configurada? (nunca su valor). No dice si Qdrant la EXIGE.
        authConfigured: Boolean(apiKey),
        error: probe.error ?? null,
      },
      embeddings: { provider: embedding.provider, model: embedding.model, vectorSize: embedding.vectorSize },
      collection: { name: collection, exists: false },
      capabilities: { facet: supportsFacet(probe.version) },
    };
    if (!probe.reachable) return result;

    try {
      const { exists } = await client.collectionExists(collection);
      if (!exists) return result; // todavía no se ha ingestado nada: la colección se crea con el primer documento
      const info = await client.getCollection(collection);
      const described = describeCollection(info, embedding.vectorSize);
      result.collection = { name: collection, exists: true, ...described };
      result.capabilities.facetUsable = result.capabilities.facet && described.indexedPayloadFields.includes("source");
      if (described.dimensionMatches === false) {
        result.collection.problem =
          `La colección guarda vectores de ${described.vectorSize} dimensiones y el modelo de embeddings activo produce ${embedding.vectorSize}. ` +
          "Si se cambió el proveedor o el modelo, hay que recrear la colección y volver a ingestar los documentos.";
      }
    } catch (error) {
      result.collection = { name: collection, exists: null, error: redact(error?.message ?? "no se pudo leer la colección") };
    }
    return result;
  }

  /** Documentos de la colección (agrupados por `source`) con su cantidad de trozos. */
  async function listDocuments() {
    const { exists } = await client.collectionExists(collection);
    if (!exists) return { documents: [], totalChunks: 0, method: "ninguno", truncated: false };

    const probe = await probeQdrant();
    const info = await client.getCollection(collection);
    const facetUsable = supportsFacet(probe.version) && Object.keys(info?.payload_schema ?? {}).includes("source");

    if (facetUsable) {
      const { hits } = await client.facet(collection, { key: "source", limit: MAX_FACET_HITS, exact: true });
      const documents = hits
        .map((hit) => ({ source: String(hit.value), chunks: hit.count }))
        .sort((a, b) => a.source.localeCompare(b.source, "es"));
      return { documents, totalChunks: documents.reduce((sum, doc) => sum + doc.chunks, 0), method: "facet", truncated: hits.length >= MAX_FACET_HITS };
    }

    // Sin facet (versión vieja o sin índice en `source`): se recorre la colección pidiendo solo el campo source.
    const points = [];
    let offset;
    let truncated = false;
    do {
      const page = await client.scroll(collection, { limit: SCROLL_PAGE, offset, with_payload: ["source"], with_vector: false });
      points.push(...page.points);
      offset = page.next_page_offset ?? undefined;
      if (points.length >= MAX_SCROLL_POINTS && offset !== undefined) {
        truncated = true;
        break;
      }
    } while (offset !== undefined);
    const documents = aggregateSources(points);
    return { documents, totalChunks: points.length, method: "recorrido", truncated };
  }

  /** Trozos de UN documento, en el orden del documento, paginados en memoria (un documento tiene decenas o cientos de trozos). */
  async function listChunks(source, { limit = 20, offset = 0 } = {}) {
    const { exists } = await client.collectionExists(collection);
    if (!exists) return { source, total: 0, chunks: [] };

    const filter = { must: [{ key: "source", match: { value: source } }] };
    const all = [];
    let cursor;
    do {
      const page = await client.scroll(collection, { filter, limit: SCROLL_PAGE, offset: cursor, with_payload: true, with_vector: false });
      all.push(...page.points);
      cursor = page.next_page_offset ?? undefined;
    } while (cursor !== undefined && all.length < MAX_CHUNKS_PER_DOCUMENT);

    all.sort((a, b) => (a.payload?.chunkIndex ?? 0) - (b.payload?.chunkIndex ?? 0));
    const size = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const start = Math.max(Number(offset) || 0, 0);
    return {
      source,
      total: all.length,
      chunks: all.slice(start, start + size).map((point) => ({
        id: point.id,
        chunkIndex: point.payload?.chunkIndex ?? null,
        heading: point.payload?.heading ?? null,
        text: preview(point.payload?.text),
        characters: String(point.payload?.text ?? "").length,
      })),
    };
  }

  /**
   * Comprueba, ANTES de gastar una llamada de embeddings, que el modelo activo produce vectores del tamaño que guarda la colección.
   * Si no (se cambió de proveedor o de modelo después de ingestar), buscar o agregar documentos falla en Qdrant con un "Bad Request"
   * sin explicación: aquí se convierte en un aviso claro, con el estado 409 y un texto que puede leer cualquier persona (el detalle
   * técnico queda en el registro). `expose` marca los errores cuyo estado y mensaje se pueden mostrar tal cual.
   */
  async function assertCompatible() {
    const { exists } = await client.collectionExists(collection);
    if (!exists) return;
    const info = await client.getCollection(collection);
    const { dimensionMatches, vectorSize } = describeCollection(info, embedding.vectorSize);
    if (dimensionMatches === false) {
      console.error(`[knowledge] la colección "${collection}" guarda vectores de ${vectorSize} dimensiones y el modelo activo (${embedding.provider}/${embedding.model}) produce ${embedding.vectorSize}: hay que recrearla y volver a ingestar.`);
      throw Object.assign(new Error("Los documentos guardados hay que volver a procesarlos antes de poder buscar o agregar nuevos. Avisa al equipo de soporte."), { status: 409, expose: true });
    }
  }

  /** Probador de búsqueda: lo mismo que hace la tool search_knowledge_base del asistente, con los puntajes a la vista. */
  async function search(query, limit = 5) {
    const text = String(query ?? "").trim();
    if (!text) throw new Error("Escribe qué buscar");
    const { exists } = await client.collectionExists(collection);
    if (!exists) return { query: text, results: [] };
    await assertCompatible();

    const vector = await embedText(text);
    const size = Math.min(Math.max(Number(limit) || 5, 1), 20);
    const { points } = await client.query(collection, { query: vector, limit: size, with_payload: true });
    return {
      query: text,
      results: points.map((point) => ({
        id: point.id,
        score: Math.round(point.score * 1000) / 1000,
        source: point.payload?.source ?? null,
        heading: point.payload?.heading ?? null,
        text: preview(point.payload?.text, 1200),
      })),
    };
  }

  return { status, listDocuments, listChunks, search, assertCompatible };
}
