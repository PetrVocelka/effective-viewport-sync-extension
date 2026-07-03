import { access, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = resolve(packageRoot, 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

const referencedFiles = [
  ...new Set(
    [
      manifest.background?.service_worker,
      manifest.action?.default_popup,
      ...Object.values(manifest.icons ?? {}),
      ...Object.values(manifest.action?.default_icon ?? {}),
      ...(manifest.content_scripts ?? []).flatMap((script) => script.js ?? []),
    ].filter(Boolean),
  ),
];

await Promise.all(referencedFiles.map((filePath) => access(resolve(packageRoot, filePath))));

console.log(`Effective Viewport Sync extension OK (${referencedFiles.length} files checked).`);
