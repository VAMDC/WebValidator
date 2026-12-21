// Validation report in the format of the Java TAPValidator (report.xsd,
// namespace http://vamdc.org/tapservice/validator/report).
import { BLOCKS } from './xmlscan.js';

const x = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function isoDate(d) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const p = (n) => String(Math.abs(n)).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}${sign}${p(off / 60 | 0)}:${p(off % 60)}`;
}

// errors: [{elementName, message, startRow, startCol, endRow, endCol}] (1-based rows/cols)
export function buildReport({ capabilitiesURL, tapURL, available, query, fileName, size, rowCount, blocks, errors }) {
  const out = [];
  out.push('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>');
  out.push('<report xmlns="http://vamdc.org/tapservice/validator/report">');
  out.push(`    <nodeCapabilitiesUrl>${x(capabilitiesURL)}</nodeCapabilitiesUrl>`);
  out.push(`    <nodeTapSyncUrl>${x(tapURL)}</nodeTapSyncUrl>`);
  out.push(`    <nodeAvailable>${available ? 'true' : 'false'}</nodeAvailable>`);
  out.push(`    <queryString>${x(query)}</queryString>`);
  out.push(`    <queryDate>${isoDate(new Date())}</queryDate>`);
  out.push(`    <documentInfo rowCount="${rowCount}" size="${size}" errorCount="${errors.length}">`);
  out.push(`        <documentFileName>${x(fileName)}</documentFileName>`);
  for (const [name, type] of BLOCKS)
    if (type) out.push(`        <blockCount type="${type}">${blocks?.[name]?.start.length ?? 0}</blockCount>`);
  out.push('    </documentInfo>');
  for (const e of errors) {
    const pos = e.startRow ? ` endCol="${e.endCol}" endRow="${e.endRow}" startCol="${e.startCol}" startRow="${e.startRow}"` : '';
    out.push(`    <validationError${pos}>`);
    out.push(`        <elementName>${x(e.elementName || '')}</elementName>`);
    out.push(`        <errorText>${x(e.message)}</errorText>`);
    out.push('    </validationError>');
  }
  out.push('</report>');
  return out.join('\n') + '\n';
}
