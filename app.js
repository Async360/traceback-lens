/**
 * app.js
 *
 * DOM wiring for traceback-lens. All the actual source-map logic lives
 * in sourcemap-core.js (which has no DOM dependency at all and is unit
 * tested on its own). This file just reads user input, calls into that
 * module, and renders the result.
 */

import {
  parseMappings,
  originalPositionFor,
  parseStackLine,
  isIndexedSourceMap,
} from './sourcemap-core.js';

const stackInput = document.getElementById('stack-input');
const mapInput = document.getElementById('map-input');
const mapFileInput = document.getElementById('map-file-input');
const resolveButton = document.getElementById('resolve-button');
const resultsBody = document.getElementById('results-body');
const resultsTable = document.getElementById('results-table');
const statusEl = document.getElementById('status');
const emptyState = document.getElementById('empty-state');

mapFileInput.addEventListener('change', async () => {
  const file = mapFileInput.files && mapFileInput.files[0];
  if (!file) {
    return;
  }
  try {
    const text = await file.text();
    mapInput.value = text;
    setStatus(`Loaded ${file.name} (${text.length.toLocaleString()} chars).`, 'info');
  } catch (err) {
    setStatus(`Could not read ${file.name}: ${err.message}`, 'error');
  }
});

resolveButton.addEventListener('click', () => {
  resolveTrace();
});

function setStatus(message, kind) {
  statusEl.textContent = message;
  statusEl.className = kind ? `status status--${kind}` : 'status';
}

function resolveTrace() {
  clearResults();

  const stackText = stackInput.value;
  const mapText = mapInput.value.trim();

  if (!stackText.trim()) {
    setStatus('Paste a stack trace first.', 'error');
    return;
  }
  if (!mapText) {
    setStatus('Paste a source map (or pick a .map file) first.', 'error');
    return;
  }

  let sourceMapObj;
  try {
    sourceMapObj = JSON.parse(mapText);
  } catch (err) {
    setStatus(`That doesn't look like valid JSON: ${err.message}`, 'error');
    return;
  }

  if (isIndexedSourceMap(sourceMapObj)) {
    setStatus(
      'This is an indexed/sectioned source map ("sections" field). ' +
        'traceback-lens only supports plain Source Map v3 documents - see the README for details.',
      'error'
    );
    return;
  }

  if (typeof sourceMapObj.mappings !== 'string') {
    setStatus('This JSON does not have a "mappings" field - is it really a source map?', 'error');
    return;
  }

  let mappings;
  try {
    mappings = parseMappings(
      sourceMapObj.mappings,
      sourceMapObj.sources || [],
      sourceMapObj.names || []
    );
  } catch (err) {
    setStatus(`Failed to parse the source map's mappings: ${err.message}`, 'error');
    return;
  }

  const lines = stackText.split('\n');
  const rows = [];
  let parsedCount = 0;

  for (const rawLine of lines) {
    if (!rawLine.trim()) {
      continue;
    }

    const parsed = parseStackLine(rawLine);
    if (!parsed) {
      rows.push({ raw: rawLine, parsed: null, resolved: null });
      continue;
    }

    parsedCount++;

    // Stack traces use 1-based columns; the mappings' generatedColumn
    // is 0-based per the Source Map v3 spec, so we shift by one before
    // querying. generatedLine is 1-based in both places already.
    const resolved = originalPositionFor(mappings, sourceMapObj.sources || [], {
      line: parsed.line,
      column: Math.max(0, parsed.column - 1),
    });

    rows.push({ raw: rawLine, parsed, resolved });
  }

  if (rows.length === 0) {
    setStatus('No non-empty lines found in the pasted stack trace.', 'error');
    return;
  }

  renderRows(rows);

  const resolvedCount = rows.filter((r) => r.resolved).length;
  setStatus(
    `Parsed ${parsedCount} of ${rows.length} line(s); resolved ${resolvedCount} to an original position.`,
    resolvedCount > 0 ? 'success' : 'error'
  );
}

function clearResults() {
  resultsBody.replaceChildren();
  resultsTable.hidden = true;
  emptyState.hidden = false;
}

function renderRows(rows) {
  emptyState.hidden = true;
  resultsTable.hidden = false;

  for (const row of rows) {
    const tr = document.createElement('tr');

    const rawCell = document.createElement('td');
    rawCell.className = 'cell-raw';
    rawCell.textContent = row.raw.trim();
    tr.appendChild(rawCell);

    const resolvedCell = document.createElement('td');
    resolvedCell.className = 'cell-resolved';

    if (!row.parsed) {
      resolvedCell.textContent = 'unrecognized stack frame format';
      tr.className = 'row-unparsed';
    } else if (!row.resolved) {
      resolvedCell.textContent = 'no mapping found for this position';
      tr.className = 'row-unresolved';
    } else {
      const { source, line, column, name } = row.resolved;
      const displayName = name || row.parsed.functionName || '(anonymous)';
      resolvedCell.textContent = `${displayName} @ ${source || '(unknown source)'}:${line}:${column + 1}`;
      tr.className = 'row-resolved';
    }

    tr.appendChild(resolvedCell);
    resultsBody.appendChild(tr);
  }
}
