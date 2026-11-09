import { pool } from "./pool.js";

/**
 * Acceso a la tabla knowledge_documents (ver schema.sql): la ficha de cada documento subido desde la pantalla "Conocimiento".
 * Se inyecta en el servicio de documentos (knowledge/documents.js) para poder probarlo sin Postgres.
 */
const COLUMNS = `source, kind, size_bytes AS "sizeBytes", chunks, context, origin, strategy, profile, warnings,
  uploaded_by_id AS "uploadedById", uploaded_by_name AS "uploadedByName", uploaded_at AS "uploadedAt", updated_at AS "updatedAt"`;

export async function listKnowledgeDocuments() {
  const { rows } = await pool.query(`SELECT ${COLUMNS} FROM knowledge_documents`);
  return rows;
}

export async function getKnowledgeDocument(source) {
  const { rows } = await pool.query(`SELECT ${COLUMNS} FROM knowledge_documents WHERE source = $1`, [source]);
  return rows[0] ?? null;
}

/** Alta o reemplazo: reingestar un documento con el mismo nombre actualiza su ficha (conserva la fecha de primera subida). */
export async function upsertKnowledgeDocument(doc) {
  const { rows } = await pool.query(
    `INSERT INTO knowledge_documents (source, kind, size_bytes, chunks, context, origin, strategy, profile, warnings, uploaded_by_id, uploaded_by_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (source) DO UPDATE SET
       kind = EXCLUDED.kind, size_bytes = EXCLUDED.size_bytes, chunks = EXCLUDED.chunks, context = EXCLUDED.context,
       origin = EXCLUDED.origin, strategy = EXCLUDED.strategy, profile = EXCLUDED.profile, warnings = EXCLUDED.warnings,
       uploaded_by_id = EXCLUDED.uploaded_by_id, uploaded_by_name = EXCLUDED.uploaded_by_name, updated_at = now()
     RETURNING ${COLUMNS}`,
    [
      doc.source,
      doc.kind,
      doc.sizeBytes ?? null,
      doc.chunks,
      doc.context || null,
      doc.origin ?? "upload",
      doc.strategy ?? null,
      doc.profile ? JSON.stringify(doc.profile) : null,
      doc.warnings ? JSON.stringify(doc.warnings) : null,
      doc.uploadedById ?? null,
      doc.uploadedByName ?? null,
    ]
  );
  return rows[0];
}

export async function removeKnowledgeDocument(source) {
  const { rowCount } = await pool.query("DELETE FROM knowledge_documents WHERE source = $1", [source]);
  return rowCount > 0;
}
