# traceback-lens

A small, entirely client-side tool for turning a minified production
JavaScript stack trace back into the original file/line/column
positions, using its source map. Paste a stack trace and a source map
(or pick a local `.map` file), and it resolves every frame it can.

**Live demo: https://Async360.github.io/traceback-lens/**

## Why this exists

The usual way to deobfuscate a production stack trace is to upload the
minified stack trace and the source map to an error-tracking SaaS. That
means handing over your source map - which is effectively your
unminified source code - to a third party, just to read one error.

traceback-lens does the whole thing in the browser instead. There is no
backend, no build step, and no external request of any kind once the
page is loaded:

**Everything runs in your browser. Nothing you paste is ever uploaded
anywhere.** Open the browser dev tools' Network tab while using it -
you'll see nothing but the initial page load.

## How to use it

1. Open `index.html` (or the [live demo](https://Async360.github.io/traceback-lens/)).
2. Paste a stack trace into the left box.
3. Paste the matching source map's raw JSON into the right box, or use
   "pick a local .map file" to load one from disk.
4. Click "Resolve stack trace".

Each recognized frame is resolved to its original source file, line,
and column (and original function name, when the source map has a
`names` entry for it).

## Supported stack trace formats

- **V8 / Chrome / Node, with a function name:**
  `    at functionName (file.js:10:5)`
- **V8 / Chrome / Node, without a function name:**
  `    at file.js:10:5`
- **Firefox:** `functionName@file.js:10:5`, including anonymous frames
  written as `@file.js:10:5`

Safari's stack trace format is close enough to Firefox's that common
cases often parse correctly, but it isn't specifically handled or
guaranteed - treat it as best-effort. Lines that don't match any known
format (for example the error-message line at the top of a trace, or
an unusual eval-wrapped frame) are simply skipped rather than causing
an error.

## Source Map v3 support

`sourcemap-core.js` implements the Base64-VLQ decoder and `mappings`
parser from the Source Map v3 spec directly - no third-party source
map library is used anywhere in this project.

Supported:

- Standard (non-indexed) Source Map v3 documents: `version`, `sources`,
  `names`, and `mappings`.
- All three segment shapes (1, 4, or 5 VLQ fields per segment).
- `sourcesContent` is ignored (not needed to resolve positions).

**Known limitation:** indexed/sectioned source maps - documents shaped
like `{"version":3,"sections":[...]}` instead of a single top-level
`mappings` string - are not supported. Pasting one shows a clear error
message rather than silently producing wrong results.

## Architecture

- `sourcemap-core.js` - pure logic, no DOM access: the VLQ decoder, the
  mappings parser, `originalPositionFor`, and the stack-line parser.
  This is the part with real unit test coverage.
- `app.js` - thin DOM wiring: reads the two text areas, calls into
  `sourcemap-core.js`, and renders a results table.
- `index.html` / `style.css` - the page itself.

No framework, no bundler, no dependencies of any kind. `index.html`
loads `app.js` as a native ES module, which in turn imports
`sourcemap-core.js` - both run unmodified in any evergreen browser.

## Running the tests

```
node --test
```

The suite in `test/sourcemap-core.test.js` covers:

- Hand-computed Base64-VLQ vectors (`0` -> `"A"`, small positive and
  negative numbers via the zigzag encoding, and multi-character values
  that exercise the continuation bit).
- A small, hand-built fixture source map (two original files, three
  mapping segments spanning two generated lines) with the expected
  decoded mappings and `originalPositionFor` results written out by
  hand, including a case that specifically catches the classic bug of
  resetting the wrong accumulators at a generated-line boundary.
- Stack-line parsing for each supported format, plus malformed/empty/
  non-string input handled gracefully (returns `null`, never throws).

## License

MIT - see [LICENSE](LICENSE).
