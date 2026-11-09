/**
 * Lee un documento subido (Word, PDF, Excel, markdown o texto) y devuelve DOS cosas:
 *  - `profile`: qué es el documento (páginas, esquema de títulos, hojas y columnas...), para mostrarlo en la pantalla ANTES de
 *    ingestarlo y para que quien lo sube le dé contexto.
 *  - `units`: los trozos ya partidos ([{ heading, text }]) que se convertirán en vectores.
 *
 * Es código puro sobre un Buffer: no toca Qdrant, la base ni la red, así que se prueba solo.
 *
 * Decisiones de Excel (lo más delicado):
 *  - Hoja de TABLA de texto (catálogo, bitácora, lista de eventos...): una fila = un trozo, con el nombre de cada columna delante
 *    del valor ("Evento: ... | Causa: ... | Acción: ..."), así la búsqueda entiende qué es cada dato.
 *  - Hoja NUMÉRICA (reportes, series de métricas): NO se indexan las filas (miles de números no sirven para búsqueda semántica y
 *    ensucian los resultados); se indexa un solo trozo de resumen para que el asistente sepa que existe y qué columnas trae.
 *  - Hojas ocultas: se omiten y se avisa (suelen ser versiones viejas o cálculos auxiliares).
 */
import path from "node:path";
import pdfParse from "pdf-parse/lib/pdf-parse.js";
import mammoth from "mammoth";
import ExcelJS from "exceljs";
import { chunkText, chunkMarkdownBySections } from "./chunk.js";

export const SUPPORTED_EXTENSIONS = [".md", ".txt", ".pdf", ".docx", ".xlsx"];

// Formatos viejos que el usuario puede intentar subir: se rechazan con una instrucción concreta en vez de un error técnico.
const LEGACY_HINTS = {
  ".doc": "Word antiguo (.doc): ábrelo en Word y guárdalo como .docx.",
  ".xls": "Excel antiguo (.xls): ábrelo en Excel y guárdalo como .xlsx.",
  ".xlsm": "Excel con macros (.xlsm): guárdalo como .xlsx (las macros no se leen).",
  ".csv": "CSV: ábrelo en Excel y guárdalo como .xlsx.",
  ".pptx": "PowerPoint todavía no está soportado.",
  ".graphml": "GraphML todavía no está soportado.",
};

const MAX_ROWS_READ = 20_000; // filas leídas por hoja (más allá, se avisa)
const MAX_COLUMNS = 60;
const SAMPLE_ROWS = 5;
const NUMERIC_SHEET_RATIO = 0.6; // si el 60 % o más de las celdas con dato son números, la hoja es numérica
const ROW_CHUNK_LIMIT = 1000; // una fila más larga que esto se parte en varios trozos
const PDF_MIN_CHARS_PER_PAGE = 80; // menos que esto por página = casi seguro un escaneo sin capa de texto

export class DocumentError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function extensionOf(name) {
  return path.extname(String(name ?? "")).toLowerCase();
}

/** Valida el nombre (que será el `source` en Qdrant) y devuelve la extensión. */
export function validateName(name) {
  const value = String(name ?? "").trim();
  if (!value) throw new DocumentError("Falta el nombre del archivo");
  if (value.length > 200) throw new DocumentError("El nombre del archivo es demasiado largo (máximo 200 caracteres)");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(value) || value.split(/[\\/]/).includes("..")) throw new DocumentError("El nombre del archivo no es válido");
  const ext = extensionOf(value);
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    throw new DocumentError(LEGACY_HINTS[ext] ?? `Formato no soportado${ext ? ` (${ext})` : ""}. Se aceptan: ${SUPPORTED_EXTENSIONS.join(", ")}.`, 415);
  }
  return ext;
}

const countWords = (text) => (text.match(/\S+/g) ?? []).length;
const tidy = (text) => String(text ?? "").replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

// ---------------------------------------------------------------------------------------------------------------------
// Markdown y texto
// ---------------------------------------------------------------------------------------------------------------------
function analyzeText(kind, buffer) {
  const text = tidy(buffer.toString("utf-8"));
  const units = kind === "md" ? chunkMarkdownBySections(text) : chunkText(text).map((piece) => ({ heading: "", text: piece }));
  const headings = kind === "md" ? [...text.matchAll(/^(#{1,6})\s+(.+)$/gm)].map((m) => ({ level: m[1].length, title: m[2].trim() })) : [];
  return {
    profile: { characters: text.length, words: countWords(text), headings: headings.slice(0, 40), headingCount: headings.length },
    units,
    strategy: kind === "md" && headings.length ? "por secciones (un trozo por título)" : "por caracteres (800 con solape de 100)",
    warnings: text ? [] : ["El archivo está vacío."],
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------------------------------------------------
async function analyzePdf(buffer) {
  let parsed;
  try {
    parsed = await pdfParse(buffer);
  } catch (error) {
    console.error("[knowledge] no se pudo leer el PDF:", error?.message ?? error); // el detalle técnico queda en el registro, no en la pantalla
    throw new DocumentError("No se pudo leer el PDF: puede estar dañado o protegido con clave.");
  }
  const text = tidy(parsed.text);
  const pages = parsed.numpages || 1;
  const charsPerPage = Math.round(text.length / pages);
  const hasTextLayer = charsPerPage >= PDF_MIN_CHARS_PER_PAGE;
  const warnings = [];
  if (!text) warnings.push("El PDF no trae texto: parece un escaneo (imágenes). Hace falta OCR, que todavía no está disponible.");
  else if (!hasTextLayer) warnings.push(`El PDF trae muy poco texto (${charsPerPage} caracteres por página): puede ser un escaneo parcial; revisa los trozos después de ingestarlo.`);
  return {
    profile: { pages, characters: text.length, words: countWords(text), charsPerPage, hasTextLayer },
    units: chunkText(text).map((piece) => ({ heading: "", text: piece })),
    strategy: "por caracteres (800 con solape de 100); un PDF pierde sus títulos al extraerse",
    warnings,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Word (.docx): se convierte a HTML con mammoth y de ahí a un markdown simple (títulos, listas y tablas) para partir por títulos.
// ---------------------------------------------------------------------------------------------------------------------
const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " " };
const decode = (value) => value.replace(/&(amp|lt|gt|quot|nbsp|#39);/g, (entity) => ENTITIES[entity] ?? entity);
const stripTags = (value) => decode(value.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

/** HTML de mammoth -> markdown mínimo. Exportada para probarla sin un .docx real. */
export function htmlToMarkdown(html) {
  let out = String(html ?? "").replace(/<img[^>]*>/gi, "");

  // Tablas: una fila por línea, celdas separadas por " | ". Va primero porque las celdas traen <p> adentro.
  out = out.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_row, inner) => {
    const cells = [...inner.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => stripTags(m[1]));
    // Sin salto antes de la fila: así las filas consecutivas quedan en líneas seguidas (el salto de antes lo pone el </p> o el <table>).
    return cells.some(Boolean) ? `${cells.join(" | ")}\n` : "";
  });
  out = out.replace(/<\/?(table|thead|tbody|tfoot)[^>]*>/gi, "\n");

  out = out.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level, inner) => {
    const title = stripTags(inner);
    return title ? `\n\n${"#".repeat(Number(level))} ${title}\n\n` : "\n";
  });
  out = out.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner) => `\n- ${stripTags(inner)}`);
  out = out.replace(/<br\s*\/?>/gi, "\n");
  out = out.replace(/<\/p>/gi, "\n\n");
  out = decode(out.replace(/<[^>]+>/g, ""));
  return tidy(out);
}

async function analyzeDocx(buffer) {
  let html;
  try {
    // Las imágenes embebidas vienen en base64 y no sirven para la búsqueda: se descartan.
    const result = await mammoth.convertToHtml({ buffer }, { convertImage: mammoth.images.imgElement(async () => ({ src: "" })) });
    html = result.value;
  } catch (error) {
    console.error("[knowledge] no se pudo leer el Word:", error?.message ?? error);
    throw new DocumentError("No se pudo leer el Word: puede estar dañado o ser un .doc antiguo con otra extensión. Ábrelo en Word y guárdalo como .docx.");
  }

  const markdown = htmlToMarkdown(html);
  const headings = [...markdown.matchAll(/^(#{1,6})\s+(.+)$/gm)].map((m) => ({ level: m[1].length, title: m[2].trim() }));
  const tables = (String(html).match(/<table/gi) ?? []).length;
  const images = (String(html).match(/<img/gi) ?? []).length;
  const warnings = [];
  if (!markdown) warnings.push("El documento no trae texto.");
  if (images) warnings.push(`El documento trae ${images} imagen(es): su contenido no se indexa (solo el texto).`);
  if (markdown && !headings.length) warnings.push("El documento no usa estilos de título de Word; se partirá por cantidad de caracteres (la búsqueda será menos precisa).");

  return {
    profile: { characters: markdown.length, words: countWords(markdown), headings: headings.slice(0, 40), headingCount: headings.length, tables, images },
    units: chunkMarkdownBySections(markdown),
    strategy: headings.length ? "por secciones (un trozo por título)" : "por caracteres (800 con solape de 100)",
    warnings,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Excel (.xlsx)
// ---------------------------------------------------------------------------------------------------------------------
/** Valor de una celda de exceljs -> { text, type } con type "n" número, "d" fecha o "s" texto. Las vacías devuelven text "". */
export function readCell(value) {
  if (value === null || value === undefined) return { text: "", type: "s" };
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return { text: "", type: "s" };
    const iso = value.toISOString();
    return { text: iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso.slice(0, 16).replace("T", " "), type: "d" };
  }
  if (typeof value === "number") return { text: String(value), type: "n" };
  if (typeof value === "boolean") return { text: value ? "sí" : "no", type: "s" };
  if (typeof value === "string") return { text: value.replace(/\s+/g, " ").trim(), type: "s" };
  if (typeof value === "object") {
    if (Array.isArray(value.richText)) return { text: value.richText.map((part) => part.text).join("").replace(/\s+/g, " ").trim(), type: "s" };
    if ("result" in value) return readCell(value.result); // fórmula: se toma el valor calculado, no la fórmula
    if (typeof value.text === "string") return { text: value.text.replace(/\s+/g, " ").trim(), type: "s" }; // hipervínculo
    if (value.error) return { text: "", type: "s" };
  }
  return { text: "", type: "s" };
}

function columnLetter(index) {
  let n = index;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

/**
 * Fila de encabezados = la primera (entre las 10 primeras) con 2+ celdas con dato y mayoría de texto. Una fila de UNA sola celda
 * (un título suelto sobre la tabla, "BITÁCORA DE EVENTOS") no cuenta, salvo que la hoja entera sea de una sola columna.
 */
export function findHeaderRow(rows) {
  const limit = Math.min(rows.length, 10);
  const mostlyText = (filled) => filled.filter((cell) => cell.type === "s").length / filled.length >= 0.6;
  const filledOf = (row) => row.filter((cell) => cell.text);

  for (let i = 0; i < limit; i++) {
    const filled = filledOf(rows[i]);
    if (filled.length >= 2 && mostlyText(filled)) return i;
  }
  const singleColumn = rows.slice(0, limit).every((row) => filledOf(row).length <= 1);
  if (singleColumn) {
    for (let i = 0; i < limit; i++) {
      const filled = filledOf(rows[i]);
      if (filled.length === 1 && mostlyText(filled)) return i;
    }
  }
  return -1;
}

/** Perfil + trozos de UNA hoja ya leída como matriz de celdas { text, type }. Exportada para probarla sin un .xlsx real. */
export function analyzeSheet(name, matrix, { truncated = false } = {}) {
  const warnings = [];
  const rows = matrix.filter((row) => row.some((cell) => cell.text));
  if (!rows.length) return { sheet: { name, kind: "vacia", rows: 0, columns: [], sample: [] }, units: [], warnings: [`La hoja "${name}" está vacía.`] };

  const headerIndex = findHeaderRow(rows);
  const width = Math.min(Math.max(...rows.map((row) => row.length)), MAX_COLUMNS);
  const headerRow = headerIndex >= 0 ? rows[headerIndex] : [];
  const used = new Set();
  const headers = Array.from({ length: width }, (_v, i) => {
    let label = headerRow[i]?.text || `Columna ${columnLetter(i + 1)}`;
    if (used.has(label)) label = `${label} (${columnLetter(i + 1)})`;
    used.add(label);
    return label;
  });
  const data = rows.slice(headerIndex + 1).map((row) => headers.map((_h, i) => row[i] ?? { text: "", type: "s" }));

  // Tipo de cada columna: según sus celdas con dato.
  const columns = headers.map((header, i) => {
    const values = data.map((row) => row[i]).filter((cell) => cell.text);
    const types = new Set(values.map((cell) => cell.type));
    const type = !values.length ? "vacía" : types.size === 1 && types.has("n") ? "número" : types.size === 1 && types.has("d") ? "fecha" : "texto";
    return { name: header, type, filled: values.length, example: values[0]?.text?.slice(0, 80) ?? null };
  });

  const filledCells = data.flat().filter((cell) => cell.text);
  const numericCells = filledCells.filter((cell) => cell.type === "n" || cell.type === "d").length;
  const numeric = filledCells.length > 0 && numericCells / filledCells.length >= NUMERIC_SHEET_RATIO;
  const kind = !data.length ? "vacia" : numeric ? "numerica" : "tabla";

  const rowAsText = (row) =>
    row
      .map((cell, i) => (cell.text ? `${headers[i]}: ${cell.text}` : null))
      .filter(Boolean)
      .join(" | ");
  const sample = data.slice(0, SAMPLE_ROWS).map(rowAsText);

  // Número de fila tal como lo ve la persona en Excel (las filas vacías no cuentan en `rows`, pero sí en la numeración real).
  const headerRowNumber = headerIndex >= 0 ? (rows[headerIndex].rowNumber ?? headerIndex + 1) : null;
  const sheet = { name, kind, rows: data.length, headerRow: headerRowNumber, columns, sample };
  if (headerIndex < 0) warnings.push(`La hoja "${name}" no tiene una fila de encabezados clara: las columnas se llaman Columna A, B...`);
  if (truncated) warnings.push(`La hoja "${name}" tiene más de ${MAX_ROWS_READ.toLocaleString("es")} filas: solo se leyeron las primeras.`);

  const units = [];
  if (kind === "tabla") {
    for (const row of data) {
      const line = rowAsText(row);
      if (!line) continue;
      if (line.length <= ROW_CHUNK_LIMIT) {
        units.push({ heading: name, text: `Hoja: ${name}\n${line}` });
      } else {
        for (const piece of chunkText(line, { chunkSize: ROW_CHUNK_LIMIT, overlap: 100 })) units.push({ heading: name, text: `Hoja: ${name}\n${piece}` });
      }
    }
  } else if (kind === "numerica") {
    const cols = columns.map((column) => `${column.name} (${column.type})`).join(", ");
    units.push({
      heading: name,
      text: `Hoja "${name}": datos numéricos (${data.length} filas). Columnas: ${cols}.\nEjemplos:\n${sample.join("\n")}`,
    });
    warnings.push(`La hoja "${name}" es numérica (${data.length} filas): no se indexan las filas, solo un resumen de sus columnas.`);
  }
  return { sheet, units, warnings };
}

async function analyzeXlsx(buffer) {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch (error) {
    console.error("[knowledge] no se pudo leer el Excel:", error?.message ?? error);
    throw new DocumentError("No se pudo leer el Excel: puede estar dañado, protegido con clave o no ser un .xlsx. Ábrelo en Excel y guárdalo de nuevo como .xlsx.");
  }

  const sheets = [];
  const units = [];
  const warnings = [];
  workbook.eachSheet((worksheet) => {
    if (worksheet.state && worksheet.state !== "visible") {
      warnings.push(`La hoja "${worksheet.name}" está oculta: se omitió.`);
      return;
    }
    const matrix = [];
    let truncated = false;
    worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (rowNumber > MAX_ROWS_READ) {
        truncated = true;
        return;
      }
      const cells = [];
      const last = Math.min(row.cellCount, MAX_COLUMNS);
      for (let c = 1; c <= last; c++) cells.push(readCell(row.getCell(c).value));
      cells.rowNumber = rowNumber;
      matrix.push(cells);
    });
    const result = analyzeSheet(worksheet.name, matrix, { truncated });
    sheets.push(result.sheet);
    units.push(...result.units);
    warnings.push(...result.warnings);
  });

  const indexed = sheets.filter((s) => s.kind === "tabla").length;
  return {
    profile: { sheetCount: sheets.length, sheets, totalRows: sheets.reduce((sum, s) => sum + s.rows, 0) },
    units,
    strategy: indexed ? "una fila = un trozo, con el nombre de cada columna" : "solo un resumen por hoja (no hay tablas de texto)",
    warnings,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Entrada pública
// ---------------------------------------------------------------------------------------------------------------------
const preview = (text, max = 300) => (text.length > max ? `${text.slice(0, max).trimEnd()}…` : text);

/**
 * @param {{ name: string, buffer: Buffer }} input
 * @returns {Promise<{ kind: string, profile: object, units: {heading:string,text:string}[], strategy: string, warnings: string[] }>}
 */
export async function analyzeDocument({ name, buffer }) {
  const ext = validateName(name);
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new DocumentError("El archivo está vacío");

  const kind = ext.slice(1);
  const result = kind === "pdf" ? await analyzePdf(buffer) : kind === "docx" ? await analyzeDocx(buffer) : kind === "xlsx" ? await analyzeXlsx(buffer) : analyzeText(kind, buffer);

  const units = result.units.filter((unit) => unit.text.trim());
  // Si el formato ya explicó por qué no hay texto (PDF escaneado, hoja vacía...), no se repite con un aviso genérico.
  if (!units.length && !result.warnings.length) result.warnings.push("No se encontró texto para indexar en este archivo.");
  return {
    kind,
    profile: result.profile,
    units,
    strategy: result.strategy,
    warnings: result.warnings,
    // Primeros trozos tal como se guardarían, para que la persona vea cómo quedó partido.
    preview: units.slice(0, 3).map((unit) => ({ heading: unit.heading || null, text: preview(unit.text) })),
  };
}
