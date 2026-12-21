# VAMDC WebValidator

**https://vamdc.github.io/WebValidator/**

A static HTML + JS port of the Java [TAPValidator](https://github.com/VAMDC/VAMDC-TAP-Validator):
query a VAMDC-TAP node (or open a file or URL), validate the returned XSAMS against the
schema, and browse the document with block locator, error list and search. No build step
and no server-side code.

## Run

Use the hosted page above for https nodes, local files, and a node under development on
`localhost` (browsers exempt loopback addresses from mixed-content blocking; Chrome asks once
for permission to access the local network).

Plain-http nodes (23 of the 39 registered ones as of 2026-12) can't be reached from an https
page. For those, run it locally over http:

```sh
uv run serve.py          # http://localhost:8765/
```

Any static web server works, as long as it serves `.mjs` as JavaScript and `.wasm` as
`application/wasm`. Opening `index.html` from `file://` does not work (ES modules and
WebAssembly need http).

The site is deployed by `.github/workflows/pages.yml` on every push to `main`. The same
workflow runs weekly to refresh `data/*.json`, and commits only when something changed.

## What it does (and how it maps to the Java tool)

| Java TAPValidator | here |
|---|---|
| Network mode: capabilities URL → TAP endpoint, restrictables, sample queries, availability check before each query | same; capabilities are fetched live, with a fallback to `data/nodes.json` when the browser can't read them (see CORS below) |
| TAP sync endpoint without capabilities | type the TAP URL and leave Capabilities empty |
| Query, Stop, query history, progress | same; history in localStorage |
| Preview (HEAD, `VAMDC-COUNT-*` headers) | same; warns if the headers aren't exposed to the browser |
| Restrictables list (double-click appends) | click appends |
| Pretty-printing of input | libxml2 `--format` |
| Xerces schema validation, errors attached to elements | libxml2 (xmllint compiled to WebAssembly) plus a JS check that IDREFs resolve; click an error to highlight its element |
| Block locator (Atom, AtomicState, … with index and "next") | same |
| Find / Find next (F3) | Ctrl+F, Enter / F3 |
| Open file / Open URL / Reload / Save | same, plus drag-and-drop |
| Save report (report.xsd format) | same format |
| Command-line mode (`-q` repeated, `xsamsN.xml` + `reportN.xml`) | Batch dialog: one query per line, per-query report download and a summary CSV |
| Processors dialog (registry consumers, copy `processors=…`, CSV) | same, plus "send document to processor" (POSTs the document URL) |
| Settings: schema locations per namespace, no-namespace schema, TAP suffix, timeouts | same; schemas can be any URL or a local folder |
| Plugin mode (Java DatabasePlug in classpath) | not ported, it needs a JVM |
| Registry URL | not usable from a browser; see below |

## Validation details

- Bundled schemas: XSAMS 1.0 from VAMDC-XSAMS master (`ff34a07`, newer than the copy in the
  Java validator: unit and process-class additions) and XSAMS 0.3 from the Java validator.
  The schema is chosen by the root element's namespace; add others in Settings. A schema URL
  can point anywhere with CORS, e.g. a branch on raw.githubusercontent.com. A local schema
  folder can be picked for the session.
- Includes and imports are crawled and given flat names for the WebAssembly filesystem.
  libxml2 treats `./x.xsd` and `x.xsd` as different files otherwise, and fails on XSAMS with
  "type already exists".
- libxml2 checks duplicate IDs, but **not dangling IDREFs** (Xerces' `cvc-id.1`). The
  validator works out which element and attribute names are xs:ID / xs:IDREF(S) from the
  loaded schema and checks the references itself. Those errors carry an "IDREF" tag.
- Error messages are libxml2's, not Xerces'. They cover the same constraints, but the wording
  and the reported line can differ. libxml2 gives a line, not a column; the element named in
  the message is looked up on that line to highlight it.
- Tested with an 11 MB / 430k-line (pretty-printed) VALD document: about 0.25 s to validate,
  about 1 s in total. Memory is the practical limit for very large documents: the text, the
  pretty-printed copy and the WebAssembly heap (capped at 2 GiB) all live in the tab.

## CORS and the node list

The browser can only read a response if the node sends `Access-Control-Allow-Origin`.
As of 2026-12:

- `/sync` GET and HEAD responses from NodeSoftware have it (and HEAD exposes the
  `VAMDC-*` headers). So do the 204 "no data" responses.
- `/capabilities`, `/availability` and HTTP 400 error responses have it from NodeSoftware
  `32c83a00` on. Nodes deployed before that can't have their capabilities read live, so
  the app falls back to the snapshot in `data/nodes.json` and says so in the node status.
  Their error messages are hidden too: the browser reports a network failure instead.

The VAMDC registry's SOAP interface has no CORS (and is currently restricted to obspm.fr),
so the node and processor lists come from the
[StaticPortal](https://github.com/VAMDC/StaticPortal) registry sync. Refresh them, including
each node's capabilities, with

```sh
uv run scripts/update_nodes.py
```

## Layout

```
index.html, css/app.css
js/app.js        UI controller
js/node.js       capabilities, availability, HEAD preview, streaming sync queries
js/validate.js   xmllint-wasm wrapper (pretty-print, validate, parse libxml2 output)
js/schemas.js    schema crawling, flat naming, ID/IDREF name derivation
js/xmlscan.js    line index, block locator, IDREF resolution, element spans
js/viewer.js     virtualised text view (millions of lines, very long lines windowed)
js/report.js     report.xml writer
vendor/xmllint-wasm/   xmllint-wasm 5.3.0 (libxml2 2.13.8), MIT
schemas/         XSAMS 1.0 and 0.3
data/            node and processor snapshot
```
