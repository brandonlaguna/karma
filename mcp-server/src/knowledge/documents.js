/**
 * Servicio de documentos de la pantalla "Conocimiento": perfilar un archivo, ingestarlo con el contexto que le da la persona
 * y borrarlo. Las dependencias (lectura del archivo, embeddings, Qdrant y la base de fichas) se inyectan para probarlo sin red.
 *
 * Flujo de la pantalla: 1) /profile -> la persona ve qué es el archivo y cómo quedaría partido, sin que se guarde nada;
 * 2) /documents -> lo mismo + ingesta, con el contexto escrito por la persona.
 */
import { randomUUID } from "node:crypto";
import { DocumentError, analyzeDocument } from "./extract.js";

export const MAX_CONTEXT_CHARS = 1500;

/** Ejecuta `worker` sobre cada elemento con a lo sumo `concurrency` en vuelo, conservando el orden del resultado. */
async function mapLimit(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

export function createDocumentService({
  analyze = analyzeDocument,
  embedText,
  replaceSource,
  deleteBySource,
  store,
  maxBytes = 25 * 1024 * 1024,
  maxChunks = 1500,
  concurrency = 4,
  newId = randomUUID,
  now = () => new Date().toISOString(),
}) {
  function checkBuffer(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new DocumentError("No llegó ningún archivo (el cuerpo de la petición está vacío)");
    if (buffer.length > maxBytes) throw new DocumentError(`El archivo supera el máximo de ${Math.round(maxBytes / 1024 / 1024)} MB`, 413);
  }

  function cleanContext(context) {
    const value = String(context ?? "").trim();
    if (value.length > MAX_CONTEXT_CHARS) throw new DocumentError(`El contexto es demasiado largo (máximo ${MAX_CONTEXT_CHARS} caracteres)`);
    return value;
  }

  /** Qué es el archivo y cómo quedaría partido. No guarda nada. */
  async function profile({ name, buffer }) {
    checkBuffer(buffer);
    const analysis = await analyze({ name, buffer });
    const warnings = [...analysis.warnings];
    const tooMany = analysis.units.length > maxChunks;
    if (tooMany) warnings.push(`El archivo genera ${analysis.units.length.toLocaleString("es")} trozos y el máximo por documento es ${maxChunks.toLocaleString("es")}: divídelo antes de subirlo.`);
    return {
      name,
      kind: analysis.kind,
      sizeBytes: buffer.length,
      strategy: analysis.strategy,
      chunkCount: analysis.units.length,
      canIngest: analysis.units.length > 0 && !tooMany,
      profile: analysis.profile,
      preview: analysis.preview,
      warnings,
    };
  }

  /** Ingesta (o reemplazo) de un documento. Todos los vectores se calculan ANTES de tocar Qdrant. */
  async function ingest({ name, buffer, context, actor }) {
    checkBuffer(buffer);
    const note = cleanContext(context);
    const analysis = await analyze({ name, buffer });
    const { units } = analysis;
    if (!units.length) throw new DocumentError("No se encontró texto para indexar en este archivo");
    if (units.length > maxChunks) throw new DocumentError(`El archivo genera ${units.length} trozos y el máximo por documento es ${maxChunks}: divídelo antes de subirlo`, 413);

    // El contexto de la persona se antepone al texto que se convierte en vector (así la búsqueda encuentra el documento por lo que
    // ES, no solo por lo que dice) pero NO a payload.text, que es lo que se muestra y lo que lee el asistente.
    const vectors = await mapLimit(units, concurrency, (unit) => embedText(note ? `Contexto del documento: ${note}\n\n${unit.text}` : unit.text));

    const batchId = newId();
    const uploadedAt = now();
    const points = units.map((unit, index) => ({
      id: newId(),
      vector: vectors[index],
      payload: {
        source: name,
        chunkIndex: index,
        heading: unit.heading || null,
        text: unit.text,
        context: note || null,
        kind: analysis.kind,
        origin: "upload",
        batchId,
        uploadedAt,
      },
    }));
    await replaceSource(name, points, batchId);

    const warnings = [...analysis.warnings];
    let record = null;
    try {
      record = await store.upsert({
        source: name,
        kind: analysis.kind,
        sizeBytes: buffer.length,
        chunks: points.length,
        context: note,
        origin: "upload",
        strategy: analysis.strategy,
        profile: analysis.profile,
        warnings: analysis.warnings,
        uploadedById: actor?.id ?? null,
        uploadedByName: actor?.name ?? null,
      });
    } catch (error) {
      // Los trozos ya quedaron en Qdrant y se pueden buscar; solo falta la ficha. No se deshace la ingesta por eso.
      console.error("[knowledge] no se pudo guardar la ficha del documento:", error?.message ?? error);
      // El detalle técnico (¿falta la migración?) ya quedó en el registro del servidor justo arriba; la persona solo necesita saber qué falta.
      warnings.push("El documento quedó guardado y ya se puede consultar, pero no se pudo registrar su información adicional (quién lo subió y su contexto). Avisa al equipo de soporte.");
    }
    return { source: name, kind: analysis.kind, chunks: points.length, record, warnings };
  }

  /** Borra un documento: sus trozos en Qdrant y su ficha. */
  async function remove(source) {
    const name = String(source ?? "").trim();
    if (!name) throw new DocumentError("Falta el nombre del documento");
    await deleteBySource(name);
    let hadRecord = false;
    try {
      hadRecord = await store.remove(name);
    } catch (error) {
      console.error("[knowledge] no se pudo borrar la ficha del documento:", error?.message ?? error);
    }
    return { source: name, removed: true, hadRecord };
  }

  /**
   * Une la lista de Qdrant (fuente de verdad de qué hay indexado) con las fichas. Un documento sin ficha se cargó con
   * "pnpm run ingest" (origin "carpeta"). Si la tabla no existe o la base falla, la lista sale igual, sin fichas.
   */
  async function withRecords(listing) {
    let records = [];
    let recordsAvailable = true;
    try {
      records = await store.list();
    } catch (error) {
      recordsAvailable = false;
      console.error("[knowledge] no se pudieron leer las fichas de documentos:", error?.message ?? error);
    }
    const bySource = new Map(records.map((record) => [record.source, record]));
    return {
      ...listing,
      recordsAvailable,
      documents: listing.documents.map((doc) => {
        const record = bySource.get(doc.source);
        return {
          ...doc,
          origin: record?.origin ?? "carpeta",
          kind: record?.kind ?? null,
          context: record?.context ?? null,
          sizeBytes: record?.sizeBytes != null ? Number(record.sizeBytes) : null,
          uploadedByName: record?.uploadedByName ?? null,
          uploadedAt: record?.uploadedAt ?? null,
          hasWarnings: Array.isArray(record?.warnings) && record.warnings.length > 0,
        };
      }),
    };
  }

  return { profile, ingest, remove, withRecords };
}
