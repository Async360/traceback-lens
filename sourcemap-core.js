/**
 * sourcemap-core.js
 *
 * Pure logic for reading Source Map v3 files and mapping generated
 * (minified) positions back to original source positions, plus a
 * best-effort parser for stack trace lines. No DOM access anywhere in
 * this file - it's a plain ES module, loadable unmodified by a
 * browser (`<script type="module">`, no bundler needed) or by Node's
 * test runner.
 *
 * Coordinate conventions used throughout this module (chosen to match
 * the long-standing convention of the "source-map" npm package, since
 * that's what most tooling authors already expect):
 *   - generatedLine / originalLine returned from parseMappings and
 *     originalPositionFor are 1-based.
 *   - generatedColumn / originalColumn are 0-based, exactly as encoded
 *     in the Source Map v3 "mappings" string.
 *
 * Known limitation: this module only supports "plain" Source Map v3
 * documents (a single `mappings` string). Indexed/sectioned source maps
 * (`{"version":3,"sections":[...]}`) are NOT supported - see README.
 */

const BASE64_CHARS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const BASE64_CHAR_TO_INT = Object.create(null);
for (let i = 0; i < BASE64_CHARS.length; i++) {
  BASE64_CHAR_TO_INT[BASE64_CHARS[i]] = i;
}

const VLQ_BASE_SHIFT = 5;
const VLQ_BASE = 1 << VLQ_BASE_SHIFT; // 32
const VLQ_BASE_MASK = VLQ_BASE - 1; // 31 (0b011111)
const VLQ_CONTINUATION_BIT = VLQ_BASE; // 32 (0b100000)

/**
 * Decode a Base64-VLQ encoded string into an array of signed integers.
 *
 * Each VLQ number is built from one or more base64 characters. Every
 * character contributes 6 bits: the top bit is a "continuation" flag
 * (more characters follow for this same number) and the low 5 bits
 * are a chunk of the number's magnitude, least-significant chunk
 * first. Once a character with no continuation bit is read, the
 * accumulated value is un-zigzagged: the least significant bit of
 * the accumulated value is the sign (1 = negative), and the
 * remaining bits (shifted right by one) are the magnitude.
 *
 * A single call can decode a whole comma-free run of numbers (this
 * is exactly what a single mapping "segment" looks like in the
 * Source Map v3 mappings field), which is why the return type is an
 * array rather than a single number.
 *
 * @param {string} str a run of base64 VLQ characters, e.g. "AAAA"
 * @returns {number[]} the decoded signed integers, in order
 */
export function decodeVLQ(str) {
  if (typeof str !== 'string') {
    throw new TypeError('decodeVLQ expects a string');
  }

  const result = [];
  let shift = 0;
  let value = 0;

  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    const digit = BASE64_CHAR_TO_INT[char];
    if (digit === undefined) {
      throw new Error(`decodeVLQ: invalid base64 VLQ character "${char}"`);
    }

    const hasContinuationBit = (digit & VLQ_CONTINUATION_BIT) !== 0;
    const chunk = digit & VLQ_BASE_MASK;
    value += chunk * Math.pow(2, shift);

    if (hasContinuationBit) {
      shift += VLQ_BASE_SHIFT;
    } else {
      const shouldNegate = (value & 1) === 1;
      value = Math.floor(value / 2);
      result.push(shouldNegate ? -value : value);
      value = 0;
      shift = 0;
    }
  }

  return result;
}

/**
 * Encode a single signed integer as a Base64-VLQ string.
 *
 * Not required for reading source maps, but implemented alongside
 * the decoder so decode/encode round-trips can be verified in
 * tests - the cheapest way to catch an inverted zigzag or shift bug.
 *
 * @param {number} num
 * @returns {string}
 */
export function encodeVLQ(num) {
  if (!Number.isInteger(num)) {
    throw new TypeError('encodeVLQ expects an integer');
  }

  let value = num < 0 ? (-num << 1) | 1 : num << 1;
  let result = '';

  do {
    let digit = value & VLQ_BASE_MASK;
    value = Math.floor(value / VLQ_BASE);
    if (value > 0) {
      digit |= VLQ_CONTINUATION_BIT;
    }
    result += BASE64_CHARS[digit];
  } while (value > 0);

  return result;
}

/**
 * Parse the `mappings` field of a Source Map v3 document into a
 * flat, queryable list of mapping records, sorted by generated
 * position (this falls out naturally from decoding the field in
 * order).
 *
 * The trickiest part of the spec, and the part most ad hoc
 * implementations get wrong: every field in a segment is a *delta*
 * from the previous value of that same field - EXCEPT the generated
 * column, whose "previous value" resets to 0 at the start of every
 * generated line. The source index, original line, original column,
 * and name index deltas all keep accumulating across line
 * boundaries; they are never reset.
 *
 * @param {string} mappingsStr the raw `mappings` string
 * @param {string[]} [sourcesList] the source map's `sources` array
 * @param {string[]} [namesList] the source map's `names` array
 * @returns {Array<{
 *   generatedLine: number,
 *   generatedColumn: number,
 *   originalFile: (string|null),
 *   originalLine: (number|null),
 *   originalColumn: (number|null),
 *   name: (string|undefined),
 *   sourceIndex: (number|null)
 * }>}
 */
export function parseMappings(mappingsStr, sourcesList, namesList) {
  if (typeof mappingsStr !== 'string') {
    throw new TypeError('parseMappings expects the mappings string');
  }

  const sources = Array.isArray(sourcesList) ? sourcesList : null;
  const names = Array.isArray(namesList) ? namesList : null;

  const mappings = [];
  const generatedLineStrings = mappingsStr.split(';');

  // Accumulators that persist across the whole mappings string (i.e.
  // across generated-line boundaries). Only generatedColumn resets
  // per generated line.
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;

  for (let lineIdx = 0; lineIdx < generatedLineStrings.length; lineIdx++) {
    const lineStr = generatedLineStrings[lineIdx];
    let generatedColumn = 0; // resets every generated line, per spec

    if (lineStr === '') {
      continue;
    }

    const segments = lineStr.split(',');
    for (const segment of segments) {
      if (segment === '') {
        continue;
      }

      const fields = decodeVLQ(segment);
      if (fields.length !== 1 && fields.length !== 4 && fields.length !== 5) {
        throw new Error(
          `parseMappings: segment "${segment}" decoded to ${fields.length} fields (expected 1, 4, or 5)`
        );
      }

      generatedColumn += fields[0];

      const mapping = {
        generatedLine: lineIdx + 1, // 1-based, matches originalLine
        generatedColumn,
        originalFile: null,
        originalLine: null,
        originalColumn: null,
        name: undefined,
        sourceIndex: null,
      };

      if (fields.length >= 4) {
        sourceIndex += fields[1];
        originalLine += fields[2];
        originalColumn += fields[3];

        mapping.sourceIndex = sourceIndex;
        mapping.originalFile = sources ? sources[sourceIndex] ?? null : null;
        mapping.originalLine = originalLine + 1; // 0-based -> 1-based
        mapping.originalColumn = originalColumn;

        if (fields.length === 5) {
          nameIndex += fields[4];
          mapping.name = names ? names[nameIndex] : undefined;
        }
      }

      mappings.push(mapping);
    }
  }

  return mappings;
}

/**
 * Find the original source position for a generated position.
 *
 * Per the standard convention for consuming Source Map v3 mappings,
 * this returns the mapping with the greatest generated position
 * (comparing line first, then column) that is still less than or
 * equal to the requested position - i.e. "the mapping that was most
 * recently in effect at this point in the generated code". If the
 * requested position comes before every mapping, returns null.
 *
 * @param {Array} mappings the array returned by parseMappings
 * @param {string[]} sourcesList the source map's `sources` array
 *   (used as a fallback to resolve a mapping's source file if the
 *   mapping itself only carries a sourceIndex)
 * @param {{line: number, column: number}} pos a 1-based generated
 *   line and 0-based generated column
 * @returns {({source: (string|null), line: (number|null), column: (number|null), name: (string|undefined)}|null)}
 */
export function originalPositionFor(mappings, sourcesList, pos) {
  if (!Array.isArray(mappings) || !pos) {
    return null;
  }

  const { line, column } = pos;
  let best = null;

  for (const mapping of mappings) {
    const isBeforeOrAt =
      mapping.generatedLine < line ||
      (mapping.generatedLine === line && mapping.generatedColumn <= column);

    if (isBeforeOrAt) {
      // Mappings are produced in ascending generated-position order,
      // so a later match is always at least as close as the last.
      best = mapping;
    } else if (mapping.generatedLine > line) {
      // Everything after this is strictly further away; stop early.
      break;
    }
  }

  if (!best) {
    return null;
  }

  const source =
    best.originalFile !== null
      ? best.originalFile
      : best.sourceIndex !== null && Array.isArray(sourcesList)
      ? sourcesList[best.sourceIndex] ?? null
      : null;

  return {
    source,
    line: best.originalLine,
    column: best.originalColumn,
    name: best.name,
  };
}

/**
 * Parse one line of a stack trace into its component parts.
 *
 * Supports, on a best-effort basis:
 *   - V8/Chrome/Node with a function name: "at foo (file.js:10:5)"
 *   - V8/Chrome/Node without a function name: "at file.js:10:5"
 *   - Firefox: "foo@file.js:10:5" or an anonymous frame "@file.js:10:5"
 *
 * Safari's format is close enough to Firefox's in common cases that
 * it often parses, but it is not specifically supported or
 * guaranteed - see README for details. Lines that don't match any
 * known format (e.g. the error message line at the top of a trace)
 * return null rather than throwing.
 *
 * @param {string} line
 * @returns {({functionName: (string|undefined), file: string, line: number, column: number}|null)}
 */
export function parseStackLine(line) {
  if (typeof line !== 'string') {
    return null;
  }

  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }

  // V8/Chrome/Node: "at functionName (file:line:col)"
  let match = trimmed.match(/^at\s+(.+?)\s+\((.+):(\d+):(\d+)\)$/);
  if (match) {
    return {
      functionName: match[1],
      file: match[2],
      line: Number(match[3]),
      column: Number(match[4]),
    };
  }

  // V8/Chrome/Node: "at file:line:col" (no function name)
  match = trimmed.match(/^at\s+(.+):(\d+):(\d+)$/);
  if (match) {
    return {
      functionName: undefined,
      file: match[1],
      line: Number(match[2]),
      column: Number(match[3]),
    };
  }

  // Firefox: "functionName@file:line:col" or "@file:line:col"
  match = trimmed.match(/^(.*)@(.+):(\d+):(\d+)$/);
  if (match) {
    const functionName = match[1].trim();
    return {
      functionName: functionName === '' ? undefined : functionName,
      file: match[2],
      line: Number(match[3]),
      column: Number(match[4]),
    };
  }

  return null;
}

/**
 * Detect whether a parsed source map JSON object is an
 * indexed/sectioned source map (`{"version":3,"sections":[...]}`),
 * which this module does not support.
 *
 * @param {object} sourceMapObj
 * @returns {boolean}
 */
export function isIndexedSourceMap(sourceMapObj) {
  return Boolean(
    sourceMapObj &&
      typeof sourceMapObj === 'object' &&
      Array.isArray(sourceMapObj.sections)
  );
}
