// Copied into a temporary consumer by verify-macos-prebuild.mjs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { compress } from 'qpdf-compress';

const fixtures = process.argv[2];
const read = (name) => readFileSync(join(fixtures, name));
function valid(pdf) {
  assert.ok(Buffer.isBuffer(pdf));
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.subarray(-10).toString().includes('%%EOF'));
}
const image = read('with-image.pdf');
const lossless = await compress(image);
const lossy = await compress(image, { lossy: true });
valid(lossless);
valid(lossy);
assert.ok(lossy.length < lossless.length, 'JPEG compression did not reduce size');
const cmyk = read('cmyk-image.pdf');
const compressedCmyk = await compress(cmyk, { lossy: true });
valid(compressedCmyk);
assert.ok(compressedCmyk.length < cmyk.length, 'CMYK JPEG compression did not reduce size');

// The existing PDF/A fixture embeds two unsubsetted TrueType CID fonts. Drive
// the native font path and verify that an embedded font stream survives.
function streamsAndText(pdf) {
  const parts = [pdf.toString('latin1')];
  for (let at = 0; ;) {
    const found = pdf.indexOf('stream', at);
    if (found === -1) break;
    at = found + 6;
    if (pdf.subarray(found - 3, found).toString('latin1') === 'end') continue;
    let start = at;
    if (pdf[start] === 0x0d) start++;
    if (pdf[start] === 0x0a) start++;
    const end = pdf.indexOf('endstream', start);
    if (end === -1) break;
    try {
      parts.push(inflateSync(pdf.subarray(start, end)).toString('latin1'));
    } catch {
      // A stream using a non-Flate filter is covered by the literal bytes.
    }
  }
  return parts.join('\n');
}
const fonts = await compress(read('pdfa3-invoice.pdf'), { stripAttachments: false });
valid(fonts);
const fontText = streamsAndText(fonts);
assert.ok((fontText.match(/\/FontFile2\b/g) ?? []).length >= 2, 'embedded TrueType fonts missing');
assert.match(fontText, /CourierNewPSMT\b/, 'regular font missing');
assert.match(fontText, /CourierNewPS-BoldMT\b/, 'bold font missing');
valid(await compress(fonts, { stripAttachments: false }));
