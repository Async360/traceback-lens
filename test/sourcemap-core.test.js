import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  decodeVLQ,
  encodeVLQ,
  parseMappings,
  originalPositionFor,
  parseStackLine,
  isIndexedSourceMap,
} from '../sourcemap-core.js';

// ---------------------------------------------------------------------------
// decodeVLQ / encodeVLQ
//
// These vectors are hand-computed against the Source Map v3 Base64-VLQ
// scheme (5 data bits per char, MSB continuation flag, zigzag sign):
//
//   0  -> zigzag 0  -> binary 000000 -> index 0  -> "A"
//   1  -> zigzag 2  -> binary 000010 -> index 2  -> "C"
//  -1  -> zigzag 3  -> binary 000011 -> index 3  -> "D"
//   2  -> zigzag 4  -> binary 000100 -> index 4  -> "E"
//  16  -> zigzag 32 -> needs 2 chars: first char carries low 5 bits (0)
//         with continuation bit set (32 -> index 32 -> "g"), second
//         char carries the remaining bit (1 -> index 1 -> "B") -> "gB"
// -16  -> zigzag 33 -> first char carries low 5 bits (1) with
//         continuation set (33 -> index 33 -> "h"), second char
//         carries remaining bit (1 -> "B") -> "hB"
// ---------------------------------------------------------------------------

describe('decodeVLQ', () => {
  test('decodes zero', () => {
    assert.deepEqual(decodeVLQ('A'), [0]);
  });

  test('decodes small positive numbers', () => {
    assert.deepEqual(decodeVLQ('C'), [1]);
    assert.deepEqual(decodeVLQ('E'), [2]);
  });

  test('decodes small negative numbers (zigzag sign bit)', () => {
    assert.deepEqual(decodeVLQ('D'), [-1]);
  });

  test('decodes multi-character (continuation bit) values', () => {
    assert.deepEqual(decodeVLQ('gB'), [16]);
    assert.deepEqual(decodeVLQ('hB'), [-16]);
  });

  test('decodes a run of several packed numbers from one string', () => {
    // Four zero-fields back to back, as commonly seen at the start of
    // a mappings string.
    assert.deepEqual(decodeVLQ('AAAA'), [0, 0, 0, 0]);
    // Matches the hand-built fixture's first segment below.
    assert.deepEqual(decodeVLQ('AAAAA'), [0, 0, 0, 0, 0]);
    assert.deepEqual(decodeVLQ('UACE'), [10, 0, 1, 2]);
    assert.deepEqual(decodeVLQ('ACDFC'), [0, 1, -1, -2, 1]);
  });

  test('rejects invalid base64 VLQ characters', () => {
    assert.throws(() => decodeVLQ('!!!'));
  });
});

describe('encodeVLQ', () => {
  test('matches the hand-computed vectors', () => {
    assert.equal(encodeVLQ(0), 'A');
    assert.equal(encodeVLQ(1), 'C');
    assert.equal(encodeVLQ(-1), 'D');
    assert.equal(encodeVLQ(2), 'E');
    assert.equal(encodeVLQ(16), 'gB');
    assert.equal(encodeVLQ(-16), 'hB');
  });

  test('round-trips through decodeVLQ for a range of integers', () => {
    for (let n = -200; n <= 200; n++) {
      assert.deepEqual(decodeVLQ(encodeVLQ(n)), [n], `round-trip failed for ${n}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Hand-built fixture source map
//
// Two original files:
//   foo.js:
//     function add(a, b) {
//       return a + b;
//     }
//   bar.js:
//     function mul(a, b) {
//       return a * b;
//     }
//
// A pretend 2-line generated (minified) file maps as follows:
//
//   generated line 1, column 0  -> foo.js line 1, column 0, name "add"
//   generated line 1, column 10 -> foo.js line 2, column 2 (no name)
//   generated line 2, column 0  -> bar.js line 1, column 0, name "mul"
//
// Encoding each segment by hand (fields are
// [genColDelta, sourceIndexDelta, origLineDelta, origColDelta, nameIndexDelta]
// and origLine/origCol/sourceIndex/nameIndex deltas accumulate across the
// WHOLE mappings string, not per line, while genColDelta resets to 0 at
// the start of each generated line):
//
//   segment 1 (line 1): deltas [0,0,0,0,0]      -> "AAAAA"
//   segment 2 (line 1): deltas [10,0,1,2]       -> "UACE"
//   segment 3 (line 2): deltas [0,1,-1,-2,1]    -> "ACDFC"
//
// mappings = "AAAAA,UACE;ACDFC"
// ---------------------------------------------------------------------------

const FIXTURE_SOURCES = ['foo.js', 'bar.js'];
const FIXTURE_NAMES = ['add', 'mul'];
const FIXTURE_MAPPINGS = 'AAAAA,UACE;ACDFC';

describe('parseMappings (hand-built fixture)', () => {
  test('decodes each segment to the expected mapping record', () => {
    const mappings = parseMappings(
      FIXTURE_MAPPINGS,
      FIXTURE_SOURCES,
      FIXTURE_NAMES
    );

    assert.equal(mappings.length, 3);

    assert.deepEqual(mappings[0], {
      generatedLine: 1,
      generatedColumn: 0,
      originalFile: 'foo.js',
      originalLine: 1,
      originalColumn: 0,
      name: 'add',
      sourceIndex: 0,
    });

    assert.deepEqual(mappings[1], {
      generatedLine: 1,
      generatedColumn: 10,
      originalFile: 'foo.js',
      originalLine: 2,
      originalColumn: 2,
      name: undefined,
      sourceIndex: 0,
    });

    assert.deepEqual(mappings[2], {
      generatedLine: 2,
      generatedColumn: 0,
      originalFile: 'bar.js',
      originalLine: 1,
      originalColumn: 0,
      name: 'mul',
      sourceIndex: 1,
    });
  });

  test('leaves originalFile/name unresolved when sources/names are omitted', () => {
    const mappings = parseMappings(FIXTURE_MAPPINGS);
    assert.equal(mappings[0].originalFile, null);
    assert.equal(mappings[0].sourceIndex, 0);
    assert.equal(mappings[2].sourceIndex, 1);
  });

  test('rejects a segment with an unsupported field count', () => {
    // 2 fields is not a valid segment shape (must be 1, 4, or 5).
    assert.throws(() => parseMappings('AA'));
  });
});

describe('originalPositionFor (hand-built fixture)', () => {
  const mappings = parseMappings(
    FIXTURE_MAPPINGS,
    FIXTURE_SOURCES,
    FIXTURE_NAMES
  );

  test('resolves an exact match on the first segment', () => {
    assert.deepEqual(
      originalPositionFor(mappings, FIXTURE_SOURCES, { line: 1, column: 0 }),
      { source: 'foo.js', line: 1, column: 0, name: 'add' }
    );
  });

  test('resolves to the nearest preceding segment on the same line', () => {
    // Column 5 falls between segment 1 (col 0) and segment 2 (col 10),
    // so the standard "greatest generated position <= target" rule
    // picks segment 1.
    assert.deepEqual(
      originalPositionFor(mappings, FIXTURE_SOURCES, { line: 1, column: 5 }),
      { source: 'foo.js', line: 1, column: 0, name: 'add' }
    );
  });

  test('resolves an exact match with no name on the segment', () => {
    assert.deepEqual(
      originalPositionFor(mappings, FIXTURE_SOURCES, { line: 1, column: 10 }),
      { source: 'foo.js', line: 2, column: 2, name: undefined }
    );
  });

  test('resolves a column past the last segment on a line to that segment', () => {
    assert.deepEqual(
      originalPositionFor(mappings, FIXTURE_SOURCES, { line: 1, column: 999 }),
      { source: 'foo.js', line: 2, column: 2, name: undefined }
    );
  });

  test('resolves the second generated line, proving deltas were not reset incorrectly', () => {
    // If sourceIndex/originalLine/originalColumn/nameIndex were
    // (incorrectly) reset at the start of generated line 2, this
    // would resolve back into foo.js instead of bar.js.
    assert.deepEqual(
      originalPositionFor(mappings, FIXTURE_SOURCES, { line: 2, column: 0 }),
      { source: 'bar.js', line: 1, column: 0, name: 'mul' }
    );
  });

  test('falls back to the last known mapping for a position beyond the last one', () => {
    assert.deepEqual(
      originalPositionFor(mappings, FIXTURE_SOURCES, { line: 3, column: 0 }),
      { source: 'bar.js', line: 1, column: 0, name: 'mul' }
    );
  });

  test('returns null for a position before every mapping', () => {
    assert.equal(
      originalPositionFor(mappings, FIXTURE_SOURCES, { line: 0, column: 0 }),
      null
    );
  });

  test('returns null when given an empty mappings array', () => {
    assert.equal(
      originalPositionFor([], FIXTURE_SOURCES, { line: 1, column: 0 }),
      null
    );
  });
});

// ---------------------------------------------------------------------------
// parseStackLine
// ---------------------------------------------------------------------------

describe('parseStackLine', () => {
  test('parses V8/Chrome/Node frames with a function name', () => {
    assert.deepEqual(parseStackLine('    at foo (bar.js:10:5)'), {
      functionName: 'foo',
      file: 'bar.js',
      line: 10,
      column: 5,
    });
  });

  test('parses V8/Chrome/Node frames without a function name', () => {
    assert.deepEqual(parseStackLine('    at bar.js:10:5'), {
      functionName: undefined,
      file: 'bar.js',
      line: 10,
      column: 5,
    });
  });

  test('parses V8/Chrome/Node frames with a colon-bearing URL (port + path)', () => {
    assert.deepEqual(
      parseStackLine('    at foo (http://localhost:8080/bar.js:10:5)'),
      {
        functionName: 'foo',
        file: 'http://localhost:8080/bar.js',
        line: 10,
        column: 5,
      }
    );
  });

  test('parses Firefox-style frames with a function name', () => {
    assert.deepEqual(parseStackLine('foo@bar.js:10:5'), {
      functionName: 'foo',
      file: 'bar.js',
      line: 10,
      column: 5,
    });
  });

  test('parses Firefox-style anonymous frames', () => {
    assert.deepEqual(parseStackLine('@bar.js:10:5'), {
      functionName: undefined,
      file: 'bar.js',
      line: 10,
      column: 5,
    });
  });

  test('returns null for the error-message line rather than throwing', () => {
    assert.equal(parseStackLine('TypeError: something went wrong'), null);
  });

  test('returns null for an empty or whitespace-only line', () => {
    assert.equal(parseStackLine(''), null);
    assert.equal(parseStackLine('   '), null);
  });

  test('returns null (never throws) for non-string input', () => {
    assert.equal(parseStackLine(null), null);
    assert.equal(parseStackLine(undefined), null);
    assert.equal(parseStackLine(42), null);
  });
});

// ---------------------------------------------------------------------------
// isIndexedSourceMap
// ---------------------------------------------------------------------------

describe('isIndexedSourceMap', () => {
  test('detects a sectioned/indexed source map', () => {
    assert.equal(isIndexedSourceMap({ version: 3, sections: [] }), true);
  });

  test('returns false for a plain source map', () => {
    assert.equal(
      isIndexedSourceMap({ version: 3, mappings: 'AAAA', sources: [] }),
      false
    );
  });

  test('returns false for garbage input', () => {
    assert.equal(isIndexedSourceMap(null), false);
    assert.equal(isIndexedSourceMap('not an object'), false);
  });
});
