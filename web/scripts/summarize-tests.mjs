// Turns Vitest's JSON report into a sanitized summary the console displays (Evidence tab).
// The raw report contains absolute local file paths, so it stays in the git-ignored .vitest/ folder and only
// relative suite names, titles and statuses are published.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const raw = JSON.parse(readFileSync('.vitest/results.json', 'utf8'));
const tests = raw.testResults.flatMap((file) =>
  file.assertionResults.map((a) => ({
    suite: file.name.split('/src/').pop() ?? 'unknown',
    title: a.title,
    status: a.status,
  })),
);
const summary = {
  numTotalTests: raw.numTotalTests,
  numPassedTests: raw.numPassedTests,
  numFailedTests: raw.numFailedTests,
  startTime: raw.startTime,
  success: raw.success,
  tests,
};
mkdirSync('src/data', { recursive: true });
writeFileSync('src/data/sandbox-test-results.json', `${JSON.stringify(summary, null, 2)}\n`);
console.log(`sandbox tests: ${summary.numPassedTests}/${summary.numTotalTests} passed`);
if (!raw.success) process.exit(1);
