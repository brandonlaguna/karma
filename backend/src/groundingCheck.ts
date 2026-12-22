/**
 * Verificación de las citas del análisis de alertas masivas: que el asistente no invente documentos ni procedimientos.
 *
 * Por qué existe: en una prueba real el modelo (gpt-4.1-mini) citó dos procedimientos que NO existen en la base de conocimiento
 * ("Gestión de Dispositivos Caídos y Caídas de Interfaces", "Gestión de Saturación de Interfaces") y les atribuyó pasos genéricos,
 * aunque el prompt lo prohibía. Con un modelo pequeño el prompt no es una garantía; esta comprobación en código sí lo es.
 *
 * Qué hace: toma las fuentes que la herramienta search_knowledge_base devolvió de verdad y comprueba que cada documento citado en
 * la sección "PASOS SEGÚN LA BASE DE CONOCIMIENTO" esté entre ellas. Si no (o si la sección no cita nada), sustituye la sección por
 * la frase de "sin procedimiento documentado": es preferible no dar pasos que darlos inventados. No toca el resto de la respuesta.
 */

/** Frase exacta que debe aparecer cuando la base de conocimiento no tiene un procedimiento aplicable. */
export const NO_PROCEDURE_SENTENCE = "No hay un procedimiento documentado en la base de conocimiento para este caso.";
const OMITTED_NOTE = "(Se omitieron pasos que no se pudieron respaldar con un documento de la base de conocimiento.)";

const fold = (value: string): string =>
  value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/**
 * Fuentes que devolvió la herramienta search_knowledge_base. Cada resultado empieza con "(fuente: <documento> > <títulos>,
 * similitud: 0.49)". Sirve sobre cualquier texto: el resultado de la herramienta o la conversación serializada.
 */
export function extractKnowledgeSources(text: string): string[] {
  const found = new Set<string>();
  for (const match of String(text ?? "").matchAll(/\(fuente: ([^\n]+?), similitud: [\d.]+\)/g)) found.add(match[1].trim());
  return [...found];
}

export interface GroundingResult {
  text: string;
  changed: boolean;
  /** Citas que no aparecen entre las fuentes devueltas por la búsqueda. */
  ungrounded: string[];
  reason?: "cita-no-respaldada" | "sin-citas" | "frase-y-pasos";
}

const HEADING_LINE = /^\s*\**\s*[A-ZÁÉÍÓÚÑ][A-ZÁÉÍÓÚÑ ]{4,}\s*\**\s*:?\s*$/;
const STEPS_HEADING_LINE = /^\s*\**\s*PASOS SEG[UÚ]N LA BASE DE CONOCIMIENTO\s*\**\s*:?\s*$/i;

export function groundStepsSection(answer: string, sources: string[]): GroundingResult {
  const lines = String(answer ?? "").split("\n");
  const start = lines.findIndex((line) => STEPS_HEADING_LINE.test(line));
  if (start === -1) return { text: answer, changed: false, ungrounded: [] };

  // La sección llega hasta el siguiente título en mayúsculas (o el final).
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (HEADING_LINE.test(lines[i]) && !STEPS_HEADING_LINE.test(lines[i])) {
      end = i;
      break;
    }
  }
  const body = lines.slice(start + 1, end).join("\n");
  if (!body.trim()) return { text: answer, changed: false, ungrounded: [] };

  const replace = (reason: GroundingResult["reason"], ungrounded: string[]): GroundingResult => {
    const rebuilt = [...lines.slice(0, start + 1), NO_PROCEDURE_SENTENCE, OMITTED_NOTE, "", ...lines.slice(end)];
    return { text: rebuilt.join("\n").replace(/\n{3,}/g, "\n\n"), changed: true, ungrounded, reason };
  };

  // ¿La sección ya es solo la frase segura (con o sin la nota)? Entonces no hay nada que corregir.
  const hasSentence = fold(body).includes(fold(NO_PROCEDURE_SENTENCE));
  const leftover = fold(body.replace(NO_PROCEDURE_SENTENCE, "").replace(OMITTED_NOTE, "")).replace(/[-*•\s.]/g, "");
  if (hasSentence && leftover.length === 0) return { text: answer, changed: false, ungrounded: [] };

  // Citas: todo lo que esté entre comillas dobles y cualquier nombre de archivo (.pdf, .docx...).
  const quoted = [...body.matchAll(/["“«]([^"”»\n]{4,200})["”»]/g)].map((m) => m[1]);
  const files = [...body.matchAll(/([\p{L}\p{N}_()\- .]{3,120}\.(?:pdf|docx|md|xlsx|txt))/giu)].map((m) => m[1].trim());
  const citations = [...new Set([...quoted, ...files].map((c) => c.trim()).filter((c) => fold(c) !== fold(NO_PROCEDURE_SENTENCE)))];

  const known = sources.map((label) => {
    const doc = label.split(" > ")[0];
    return { label: fold(label), doc: fold(doc), base: fold(doc.replace(/\.[a-z0-9]{2,5}$/i, "")) };
  });
  const isGrounded = (citation: string) => {
    const c = fold(citation);
    return known.some((k) => k.label.includes(c) || k.doc.includes(c) || (k.base.length >= 6 && c.includes(k.base)));
  };
  const ungrounded = citations.filter((c) => !isGrounded(c));

  if (hasSentence) return replace("frase-y-pasos", ungrounded); // la frase de "sin procedimiento" Y además pasos: no se puede fiar
  if (ungrounded.length) return replace("cita-no-respaldada", ungrounded);
  if (!citations.length) return replace("sin-citas", []);
  return { text: answer, changed: false, ungrounded: [] };
}
