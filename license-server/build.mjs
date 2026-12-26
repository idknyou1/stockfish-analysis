// Builds the standalone Cloudflare Worker (worker.js) by inlining admin.html and commandes.html.
// Usage: node license-server/build.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const srcFile = path.join(root, 'src', 'worker.js');
const adminFile = path.join(root, 'admin.html');
const ordersFile = path.join(root, 'commandes.html');
const outFile = path.join(root, 'worker.js');

const src = fs.readFileSync(srcFile, 'utf8');
const adminHtml = fs.readFileSync(adminFile, 'utf8');
const ordersHtml = fs.readFileSync(ordersFile, 'utf8');
const adminMarker = "'__ADMIN_HTML__'";
const ordersMarker = "'__ORDERS_HTML__'";
if (!src.includes(adminMarker)) throw new Error('Admin placeholder not found in src/worker.js');
if (!src.includes(ordersMarker)) throw new Error('Orders placeholder not found in src/worker.js');
if (adminHtml.includes('<!--__END_HTML__-->')) throw new Error('Unexpected marker in admin.html');
if (ordersHtml.includes('<!--__END_HTML__-->')) throw new Error('Unexpected marker in commandes.html');

const inlined = src
  .replace(adminMarker, () => JSON.stringify(adminHtml))
  .replace(ordersMarker, () => JSON.stringify(ordersHtml));
const out = `// GENERATED FILE - do not edit directly.\n// Source: license-server/src/worker.js + license-server/admin.html + license-server/commandes.html\n// Rebuild: node license-server/build.mjs\n${inlined}`;
fs.writeFileSync(outFile, out, 'utf8');
console.log(`Built ${path.relative(process.cwd(), outFile)} (${Buffer.byteLength(out, 'utf8')} bytes)`);
