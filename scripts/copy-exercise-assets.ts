import { copyFile, mkdir } from 'node:fs/promises';

const source = new URL('../src/data/free-exercise-db/', import.meta.url);
const destination = new URL('../dist/data/free-exercise-db/', import.meta.url);
await mkdir(destination, { recursive: true });
for (const name of ['exercises.json', 'zh-cn.json', 'manifest.json', 'LICENSE.md', 'upstream-schema.json']) {
  await copyFile(new URL(name, source), new URL(name, destination));
}

const rulesSource = new URL('../src/data/motion-rules/', import.meta.url);
const rulesDestination = new URL('../dist/data/motion-rules/', import.meta.url);
await mkdir(rulesDestination, { recursive: true });
await copyFile(new URL('campus-rules.json', rulesSource), new URL('campus-rules.json', rulesDestination));
