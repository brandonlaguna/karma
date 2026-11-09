import express, { Router } from "express";
import { z } from "zod";
import { authMiddleware } from "../auth/jwtMiddleware.js";
import { createKnowledgeAdmin } from "../knowledge/admin.js";
import { createDocumentService } from "../knowledge/documents.js";
import { DocumentError } from "../knowledge/extract.js";
import { client, COLLECTION_NAME, QDRANT_URL, QDRANT_API_KEY, replaceSource, deleteBySource } from "../knowledge/qdrant.js";
import { embedText, EMBEDDING_MODEL, EMBEDDING_PROVIDER, EMBEDDING_VECTOR_SIZE } from "../knowledge/embeddings.js";
import { listKnowledgeDocuments, upsertKnowledgeDocument, removeKnowledgeDocument } from "../db/knowledgeDocuments.js";

/**
 * API de la pantalla "Conocimiento" de EPISTECH (la consume su backend con el JWT de la sesión; el navegador nunca habla con
 * ai-lab ni con Qdrant). Lectura: estado, documentos, trozos y probador de búsqueda. Escritura: perfilar, subir y borrar documentos.
 *
 * KNOWLEDGE_READ_CLAIMS / KNOWLEDGE_WRITE_CLAIMS (separados por coma): claims que se piden para consultar / para subir y borrar.
 * Vacío = basta con estar autenticado (y con AUTH_ENFORCE != true, ni eso: ver jwtMiddleware).
 */
const claimsFrom = (value) =>
  String(value ?? "")
    .split(",")
    .map((claim) => claim.trim())
    .filter(Boolean);
const readClaims = claimsFrom(process.env.KNOWLEDGE_READ_CLAIMS);
const writeClaims = claimsFrom(process.env.KNOWLEDGE_WRITE_CLAIMS);

const MAX_UPLOAD_MB = Number(process.env.KNOWLEDGE_MAX_UPLOAD_MB) || 25;
const MAX_CHUNKS = Number(process.env.KNOWLEDGE_MAX_CHUNKS) || 1500;

export const knowledgeAdmin = createKnowledgeAdmin({
  client,
  collection: COLLECTION_NAME,
  qdrantUrl: QDRANT_URL,
  apiKey: QDRANT_API_KEY,
  embedText,
  embedding: { provider: EMBEDDING_PROVIDER, model: EMBEDDING_MODEL, vectorSize: EMBEDDING_VECTOR_SIZE },
});

export const documentService = createDocumentService({
  embedText,
  replaceSource,
  deleteBySource,
  store: { list: listKnowledgeDocuments, upsert: upsertKnowledgeDocument, remove: removeKnowledgeDocument },
  maxBytes: MAX_UPLOAD_MB * 1024 * 1024,
  maxChunks: MAX_CHUNKS,
});

// Los mensajes los ve una persona en la pantalla: en español y diciendo qué corregir.
const searchSchema = z.object({
  query: z.string("Falta el texto a buscar").min(1, "Escribe qué buscar").max(500, "La búsqueda es demasiado larga (máximo 500 caracteres)"),
  limit: z
    .number("El límite debe ser un número")
    .int("El límite debe ser un número entero")
    .min(1, "El límite mínimo es 1")
    .max(20, "El límite máximo es 20")
    .optional(),
});

const router = Router();
const canRead = authMiddleware(readClaims.length ? readClaims : null);
const canWrite = authMiddleware(writeClaims.length ? writeClaims : null);

// Un error solo muestra su estado y su mensaje si es NUESTRO y está redactado para la persona (DocumentError, o los marcados con
// `expose`). Cualquier otro (Qdrant, la red, el modelo de embeddings) trae un `status` o un texto de otra capa ("Bad Request") que no
// significa nada para quien usa la pantalla: se responde 500 con un mensaje general y el detalle queda en el registro.
const isExposed = (error) => error instanceof DocumentError || error?.expose === true;
const respond = (handler) => async (req, res) => {
  try {
    res.json(await handler(req));
  } catch (error) {
    console.error("[knowledge] error:", error?.status ?? "", error?.message ?? error);
    if (isExposed(error)) return res.status(error.status ?? 500).json({ error: error.message });
    res.status(500).json({ error: "Error interno del servicio de conocimiento" });
  }
};

const badRequest = (message) => Object.assign(new Error(message), { status: 400, expose: true });

// Quién hizo el cambio, para la ficha del documento (mismo criterio que la matriz RACI).
const actorFrom = (req) => {
  const user = req.auth?.user;
  const id = user?.Id ?? req.auth?.subject ?? null;
  return { id: id === null ? null : String(id), name: user?.Nombre ?? null };
};

// El archivo llega como cuerpo binario (cualquier Content-Type que no sea JSON: el parser JSON global solo toma application/json),
// con su nombre en ?name=. Sin multipart: no hace falta otra librería.
const rawFile = express.raw({ type: () => true, limit: `${MAX_UPLOAD_MB}mb` });
const rawFileErrors = (err, _req, res, next) => {
  if (err?.type === "entity.too.large") return res.status(413).json({ error: `El archivo supera el máximo de ${MAX_UPLOAD_MB} MB` });
  return next(err);
};

const fileNameFrom = (req) => {
  const name = String(req.query.name ?? "").trim();
  if (!name) throw badRequest('Falta "name" (nombre del archivo)');
  return name;
};

router.get("/status", canRead, respond(() => knowledgeAdmin.status()));
router.get("/documents", canRead, respond(async () => documentService.withRecords(await knowledgeAdmin.listDocuments())));

// El nombre del documento va en la query (no en la ruta): puede traer barras, espacios o tildes.
router.get(
  "/documents/chunks",
  canRead,
  respond((req) => {
    const source = String(req.query.source ?? "").trim();
    if (!source) throw badRequest('Falta "source" (nombre del documento)');
    return knowledgeAdmin.listChunks(source, { limit: req.query.limit, offset: req.query.offset });
  })
);

router.post(
  "/search",
  canRead,
  respond((req) => {
    const parsed = searchSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues.map((issue) => issue.message).join("; "));
    return knowledgeAdmin.search(parsed.data.query, parsed.data.limit);
  })
);

// Paso 1 de la subida: qué es el archivo y cómo quedaría partido. No guarda nada.
router.post("/documents/profile", canWrite, rawFile, rawFileErrors, respond((req) => documentService.profile({ name: fileNameFrom(req), buffer: req.body })));

// Paso 2: ingesta (o reemplazo, si ya hay un documento con ese nombre) con el contexto escrito por la persona (?context=).
router.post(
  "/documents",
  canWrite,
  rawFile,
  rawFileErrors,
  respond(async (req) => {
    const name = fileNameFrom(req);
    // Antes de leer el archivo y calcular vectores (que cuestan tiempo y dinero): ¿la base acepta los vectores del modelo actual?
    await knowledgeAdmin.assertCompatible();
    return documentService.ingest({ name, buffer: req.body, context: req.query.context, actor: actorFrom(req) });
  })
);

router.delete(
  "/documents",
  canWrite,
  respond((req) => {
    const source = String(req.query.source ?? "").trim();
    if (!source) throw badRequest('Falta "source" (nombre del documento)');
    return documentService.remove(source);
  })
);

export default router;
