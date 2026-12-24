import assert from 'node:assert/strict';
import test from 'node:test';
import { ESLint } from 'eslint';

// Exercise the plugins through Next's flat config, including its ESLint 10 adapters.
test('Next.js lint rules run on TypeScript and JSX', async () => {
  const eslint = new ESLint();
  const examples = [
    ['react/no-unescaped-entities', "export function Copy() { return <p>can't</p> }"],
    ['import/no-anonymous-default-export', 'export default {}'],
    ['jsx-a11y/alt-text', 'export function Photo() { return <img src="/photo.png" /> }'],
    ['react-hooks/exhaustive-deps', "import { useMemo } from 'react'; export function useKey(id: string) { return useMemo(() => id, []) }"],
    ['@next/next/no-page-custom-font', 'export function Head() { return <link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet" /> }'],
  ];

  for (const [rule, source] of examples) {
    const [result] = await eslint.lintText(source, { filePath: 'src/app/lint-fixture/page.tsx' });
    assert.ok(result.messages.some(message => message.ruleId === rule), `Expected ${rule}`);
  }
});
