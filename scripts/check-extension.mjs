import { access, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = resolve(packageRoot, 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

if (manifest.manifest_version !== 3) {
  throw new Error(`Expected manifest_version 3, got ${manifest.manifest_version}`);
}

if (typeof manifest.description !== 'string' || manifest.description.length > 132) {
  throw new Error(
    `Chrome Web Store manifest description must be <= 132 chars (got ${manifest.description?.length ?? 0}).`,
  );
}

if ((manifest.permissions ?? []).includes('downloads')) {
  throw new Error('Unused "downloads" permission must not be present in manifest.json.');
}

if (!manifest.minimum_chrome_version) {
  throw new Error('manifest.json must specify minimum_chrome_version.');
}

const referencedFiles = [
  ...new Set(
    [
      manifest.background?.service_worker,
      manifest.action?.default_popup,
      'src/app-origins.js',
      'src/popup.js',
      'src/popup.css',
      ...Object.values(manifest.icons ?? {}),
      ...Object.values(manifest.action?.default_icon ?? {}),
      ...(manifest.content_scripts ?? []).flatMap((script) => script.js ?? []),
    ].filter(Boolean),
  ),
];

await Promise.all(referencedFiles.map((filePath) => access(resolve(packageRoot, filePath))));

console.log(`Effective Viewport Sync extension OK (${referencedFiles.length} files checked).`);
