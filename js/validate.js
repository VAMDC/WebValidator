import { validateXML, memoryPages } from '../vendor/xmllint-wasm/index-browser.mjs';

const DOC = 'document.xml';
const MEM = { initialMemoryPages: 1024, maxMemoryPages: 2 * memoryPages.GiB };
const huge = (args) => ['--huge', ...args];

// xmllint writes "file:line: <what> : message" followed, for parser errors, by a
// context line and a caret line. Group those and keep only the ones for `fileName`
// (errors in other files are schema compilation problems, reported separately).
function parseStderr(stderr) {
  const errors = [];
  const schemaErrors = [];
  let cur = null;
  for (const line of stderr.split('\n')) {
    const m = line.match(/^([^:\s]+):(\d+): (.*)$/);
    if (m) {
      cur = { file: m[1], line: +m[2], raw: m[3], context: [] };
      (m[1] === DOC ? errors : schemaErrors).push(cur);
    } else if (/^\S+ (validates|fails to validate)$/.test(line) || /^WXS schema .* failed to compile$/.test(line)) {
      cur = null;
    } else if (line.trim() && cur) {
      cur.context.push(line);
    } else if (line.trim()) {
      schemaErrors.push({ file: '', line: 0, raw: line, context: [] });
    }
  }
  return { errors: errors.map(splitMessage), schemaErrors };
}

// "element Foo: Schemas validity error : Element '{ns}Foo': text" -> parts
function splitMessage(e) {
  const m = e.raw.match(/^(?:(element|attribute|namespace) ([^:]+): )?(.*?) error : (.*)$/s);
  const out = { line: e.line, element: null, category: 'markup', message: e.raw, context: e.context };
  if (m) {
    out.element = m[2] || null;
    out.category = m[3];
    out.message = m[4];
  }
  if (!out.element) {
    const em = out.message.match(/^Element '(?:\{[^}]*\})?([^']+)'/);
    if (em) out.element = em[1];
  }
  out.message = out.message.replace(/\{http:\/\/vamdc\.org\/xml\/xsams\/[\d.]+\}/g, '');
  return out;
}

export async function prettyPrint(text) {
  try {
    const r = await validateXML({ xml: [{ fileName: DOC, contents: text }], normalization: 'format', modifyArguments: huge, ...MEM });
    if (!r.valid) return { text: null, errors: parseStderr(r.rawOutput || '').errors };
    return { text: r.normalized, errors: [] };
  } catch (e) {
    if (e.code === undefined) throw e;
    return { text: null, errors: parseStderr(e.message).errors };
  }
}

// Returns {errors, schemaErrors, wellFormed}
export async function validate(text, schemaSet) {
  const opts = {
    xml: [{ fileName: DOC, contents: text }],
    modifyArguments: huge,
    ...MEM,
  };
  if (schemaSet) {
    opts.schema = [schemaSet.main];
    opts.preload = schemaSet.preload.map(({ fileName, contents }) => ({ fileName, contents }));
  }
  try {
    const r = await validateXML(opts);
    const { errors, schemaErrors } = parseStderr(r.rawOutput || '');
    // libxml2 2.13 exits with the validation-failure code on parse errors too
    return { errors, schemaErrors, wellFormed: !errors.some((e) => /parser/i.test(e.category)) };
  } catch (e) {
    if (e.code === undefined) throw e;
    const { errors, schemaErrors } = parseStderr(e.message);
    // exit code 5: schema could not be compiled
    if (e.code === 5 || (schemaErrors.length && !errors.length))
      return { errors, schemaErrors: schemaErrors.length ? schemaErrors : [{ raw: e.message }], wellFormed: true, schemaFailed: true };
    return { errors, schemaErrors, wellFormed: false };
  }
}
