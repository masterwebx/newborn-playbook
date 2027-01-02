const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const webDir = path.join(rootDir, 'www');

const filesToCopy = [
  'index.html',
  'app.css',
  'tracker.js',
  'sync.js',
  'tips-data.js',
  'manifest.json',
  'sw.js',
];

const dirsToCopy = [
  'icons',
];

fs.rmSync(webDir, { recursive: true, force: true });
fs.mkdirSync(webDir, { recursive: true });

for (const file of filesToCopy) {
  const src = path.join(rootDir, file);
  const dest = path.join(webDir, file);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required web asset: ${file}`);
  }
  fs.copyFileSync(src, dest);
}

for (const dir of dirsToCopy) {
  const src = path.join(rootDir, dir);
  const dest = path.join(webDir, dir);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required asset directory: ${dir}`);
  }
  fs.cpSync(src, dest, { recursive: true });
}

console.log('Copied web assets into www/');
