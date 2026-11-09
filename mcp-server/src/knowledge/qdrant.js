import { QdrantClient } from "@qdrant/js-client-rest";
import { EMBEDDING_VECTOR_SIZE } from "./embeddings.js";

export const QDRANT_URL = process.env.QDRANT_URL || "http://qdrant:6333";
export const COLLECTION_NAME = process.env.QDRANT_COLLECTION || "noc_knowledge_base";
// Clave de API de Qdrant (QDRANT__SERVICE__API_KEY en su contenedor). Sin ella Qdrant acepta a cualquiera que llegue a su puerto;
// con ella, ai-lab la manda en cada llamada. Opcional: vacía = como siempre.
export const QDRANT_API_KEY = process.env.QDRANT_API_KEY || undefined;

export const client = new QdrantClient({ url: QDRANT_URL, ...(QDRANT_API_KEY ? { apiKey: QDRANT_API_KEY } : {}) });

let collectionReady = false;

/**
 * Crea la colección si todavía no existe. Se llama antes de cada
 * upsert/search en vez de una sola vez al arrancar -- este servicio no
 * mantiene estado entre requests (modo stateless, ver index.ts), así
 * que no hay un "startup" fijo donde hacer esto una sola vez.
 */
export async function ensureCollection() {
  if (collectionReady) return;

  const { exists } = await client.collectionExists(COLLECTION_NAME);

  if (!exists) {
    await client.createCollection(COLLECTION_NAME, {
      vectors: { size: EMBEDDING_VECTOR_SIZE, distance: "Cosine" },
    });
    console.log(`Colección "${COLLECTION_NAME}" creada en Qdrant (${EMBEDDING_VECTOR_SIZE} dim, coseno).`);
  } else {
    const info = await client.getCollection(COLLECTION_NAME);
    const existingSize = info.config?.params?.vectors?.size;
    if (existingSize && existingSize !== EMBEDDING_VECTOR_SIZE) {
      throw new Error(
        `La colección "${COLLECTION_NAME}" guarda vectores de ${existingSize} dim pero el modelo de embeddings ` +
          `activo produce ${EMBEDDING_VECTOR_SIZE}. Se cambió EMBEDDING_PROVIDER/EMBEDDING_MODEL: borra la colección ` +
          `(o usa otra QDRANT_COLLECTION) y vuelve a correr "pnpm run ingest".`
      );
    }
  }

  collectionReady = true;
}

export async function upsertChunks(points) {
  await ensureCollection();
  return client.upsert(COLLECTION_NAME, { wait: true, points });
}

/**
 * Borra todos los puntos de un archivo (payload.source == source) ANTES
 * de volver a subir sus chunks frescos -- así reingestar un documento
 * editado REEMPLAZA su contenido en vez de acumularlo (el problema de
 * duplicación que tenía el ingest original). No toca los puntos de
 * otros archivos.
 */
export async function deleteBySource(source) {
  await ensureCollection();
  return client.delete(COLLECTION_NAME, {
    wait: true,
    filter: { must: [{ key: "source", match: { value: source } }] },
  });
}

/**
 * Reemplaza TODOS los trozos de un documento por unos nuevos sin dejar un hueco: primero sube los nuevos (todos con el mismo
 * `batchId` en su payload) y solo después borra los anteriores del mismo `source` (los que no traen ese batchId). Si la subida
 * falla a medias, el documento anterior sigue intacto (lo que quede de la subida nueva se limpia con el siguiente reemplazo).
 * `deleteBySource` + `upsertChunks` en ese orden dejaría el documento vacío si algo fallara entre los dos pasos.
 */
export async function replaceSource(source, points, batchId, { batchSize = 100 } = {}) {
  await ensureCollection();
  for (let i = 0; i < points.length; i += batchSize) {
    await client.upsert(COLLECTION_NAME, { wait: true, points: points.slice(i, i + batchSize) });
  }
  await client.delete(COLLECTION_NAME, {
    wait: true,
    filter: { must: [{ key: "source", match: { value: source } }], must_not: [{ key: "batchId", match: { value: batchId } }] },
  });
}

/**
 * FIX: @qdrant/js-client-rest ^1.18 removió client.search() -- la API
 * de búsqueda por vector ahora es client.query() (Query API), con el
 * vector bajo la key "query" (no "vector") y la respuesta envuelta en
 * "{ points: [...] }" en vez de un array plano como devolvía search().
 * Se desenvuelve acá para no tener que tocar el consumidor
 * (index.ts sigue recibiendo un array de {id, score, payload, ...}).
 */
export async function searchKnowledgeBase(vector, limit = 5) {
  await ensureCollection();
  const result = await client.query(COLLECTION_NAME, {
    query: vector,
    limit,
    with_payload: true,
  });
  return result.points;
}
