// Roda todas as suites (cada arquivo e autoexecutavel): node tests/all.mjs
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const files = ['run-tests.mjs', 'foundation.test.mjs', 'engine.test.mjs', 'export.test.mjs', 'ui.test.mjs'];
const failedFiles = files.filter((f) => {
  const res = spawnSync(process.execPath, [fileURLToPath(new URL(f, import.meta.url))], { stdio: 'inherit' });
  return res.status !== 0;
});

console.log(failedFiles.length ? `\nSuites com falha: ${failedFiles.join(', ')}` : '\nTodas as suites passaram.');
process.exit(failedFiles.length ? 1 : 0);
