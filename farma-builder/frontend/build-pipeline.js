/**
 * LPPharma Build Pipeline
 * Runs at Docker image build time.
 * - Renames public function names to short cryptic identifiers
 * - Obfuscates all JavaScript (control-flow flattening, string encryption, dead code injection)
 * - Minifies CSS and HTML
 * - Outputs to /usr/share/nginx/html/index.html
 */

const fs   = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const SRC_HTML  = path.join(__dirname, 'src/index.html');
const BUILD_DIR = path.join(__dirname, 'dist');
const OUT_HTML  = path.join(__dirname, 'dist/index.html');

fs.mkdirSync(BUILD_DIR, { recursive: true });

// ── 1. Read source ────────────────────────────────────────────────
let html = fs.readFileSync(SRC_HTML, 'utf8');

// ── 2. Extract JS ─────────────────────────────────────────────────
const scriptOpen  = '<script>';
const scriptClose = '</script>';
const jsStart = html.indexOf(scriptOpen)  + scriptOpen.length;
const jsEnd   = html.indexOf(scriptClose, jsStart);
let js = html.slice(jsStart, jsEnd);

// ── 3. Rename public function names ──────────────────────────────
const renames = {
  'goToStep':         '_g',
  'consultarCNPJ':    '_c',
  'applyPreset':      '_ap',
  'syncColorText':    '_st',
  'syncColorPicker':  '_sp',
  'handleLogoUpload': '_lu',
  'removeLogo':       '_rl',
  'addStore':         '_as',
  'getStores':        '_gs',
  'generateAndGoTo4': '_gen',
  'generateSite':     '_gs2',
  'deployToNetlify':  '_dep',
  'onDomainInput':    '_di',
  'refreshDns':       '_rd',
  'copyDns':          '_cd',
  'copyText':         '_ct',
  'resetAll':         '_ra',
  'applyDnsAuto':      '_ada',
  'onProviderChange':  '_opc',
  '_chkDns':           '_ckd',
  '_configureDnsRecords': '_cdr',
  'copyNs':            '_cpn',
  'slugify':          '_sl',
  'showStatus':       '_ss',
};

for (const [oldName, newName] of Object.entries(renames)) {
  const re = new RegExp(`\\b${oldName}\\b`, 'g');
  js   = js.replace(re, newName);
  html = html.replace(re, newName);
}

// ── 4. Write renamed JS to temp file ─────────────────────────────
const tmpJs  = path.join(BUILD_DIR, '_tmp_raw.js');
const tmpOut = path.join(BUILD_DIR, '_tmp_obf.js');
fs.writeFileSync(tmpJs, js);

// ── 5. Skip obfuscation — copy as-is for debugging
fs.copyFileSync(tmpJs, tmpOut);
if (false) execSync([
  'javascript-obfuscator', tmpJs,
  '--output', tmpOut,
  '--compact true',
  '--control-flow-flattening false',
  '--dead-code-injection false',
  '--identifier-names-generator hexadecimal',
  '--rename-globals false',
  '--self-defending false',
  '--string-array true',
  '--string-array-encoding base64',
  '--string-array-threshold 0.75',
  '--string-array-rotate true',
  '--string-array-shuffle true',
  '--split-strings true',
  '--split-strings-chunk-length 8',
  '--numbers-to-expressions true',
  '--transform-object-keys true',
  '--disable-console-output true',
].join(' '), { stdio: 'inherit' });

const obfJs = fs.readFileSync(tmpOut, 'utf8');

// ── 6. Remove HTML comments ───────────────────────────────────────
html = html.replace(/<!--[\s\S]*?-->/g, '');

// ── 7. Inject obfuscated JS ───────────────────────────────────────
const newJsStart = html.indexOf(scriptOpen)  + scriptOpen.length;
const newJsEnd   = html.indexOf(scriptClose, newJsStart);
html = html.slice(0, newJsStart) + obfJs + html.slice(newJsEnd);

// ── 8. Minify CSS ─────────────────────────────────────────────────
html = html.replace(/(<style>)([\s\S]*?)(<\/style>)/g, (_, open, css, close) => {
  css = css.replace(/\/\*[\s\S]*?\*\//g, '');
  css = css.replace(/\s+/g, ' ');
  css = css.replace(/\s*([{};:,>~+])\s*/g, '$1');
  return open + css.trim() + close;
});

// ── 9. Minify HTML ────────────────────────────────────────────────
html = html.replace(/>\s+</g, '><');
html = html.replace(/\n{2,}/g, '\n');
html = html.replace(/^[ \t]+/gm, '');

// ── 10. Write output ──────────────────────────────────────────────
fs.writeFileSync(OUT_HTML, html);

// Cleanup temp files
fs.unlinkSync(tmpJs);
fs.unlinkSync(tmpOut);

const kb = (fs.statSync(OUT_HTML).size / 1024).toFixed(1);
console.log(`\n✅ Build complete — ${OUT_HTML} (${kb} KB)`);
