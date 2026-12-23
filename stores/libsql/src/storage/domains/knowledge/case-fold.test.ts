import { createClient } from '@libsql/client';
import { afterAll, expect, it } from 'vitest';

import { knowledgeSearchGlobs } from './pages';

// SQLite's lower() folds ASCII only (#31774). knowledgeSearchGlobs must give the same answer as
// JavaScript's toLowerCase().includes(word), which the in-memory store uses.
const db = createClient({ url: ':memory:' });
afterAll(() => db.close());

const matchesInSql = async (text: string, word: string) => {
  for (const pattern of knowledgeSearchGlobs(word)) {
    const column = (word.match(/i\u0307/g)?.length ?? 0) > 3 ? "replace(lower(?), 'İ', 'i̇')" : 'lower(?)';
    const result = await db.execute({ sql: `SELECT ${column} GLOB ? AS hit`, args: [text, pattern] });
    if (Number(result.rows[0]!.hit) === 1) return true;
  }
  return false;
};

it('matches like JavaScript lowercasing for named non-ASCII capitals', async () => {
  const cases: [text: string, word: string, hit: boolean][] = [
    ['Área financeira', 'área', true],
    ['ÓRGÃOS E ENTIDADES', 'órgãos', true],
    ['Возврат средств', 'возврат', true],
    ['Über Erstattungen', 'über', true],
    ['ΕΠΙΣΤΡΟΦΉ', 'επιστροφή', true],
    ['Flug nach İSTANBUL', 'i̇stanbul', true],
    ['Flug nach İSTANBUL', 'istanbul', false],
    ['Ankara İ', 'ankara i', true],
    ['\u212Aelvin', 'kelvin', true],
    ['\u212Bngström', 'ångström', true],
    ['Gestão de riscos', 'gestão', true],
    ['Refund', 'refund', true],
    ['Área', 'area', false],
    ['ΕΠΙΣΤΡΟΦΉΣ', 'επιστροφής', true],
    ['ΣΟΦΊΑ', 'σοφία', true],
    ['a*b?c[d]', '*b?c[d]', true],
    ['a*b?c[d]', 'xb', false],
    ['i\u0307'.repeat(4), 'i\u0307'.repeat(4), true],
    ['İi\u0307İi\u0307', 'i\u0307'.repeat(4), true],
  ];
  for (const [text, word, hit] of cases) {
    expect(text.toLowerCase().includes(word), `${text} / ${word} in JS`).toBe(hit);
    expect(await matchesInSql(text, word), `${text} / ${word} in SQL`).toBe(hit);
  }
});

it('agrees with JavaScript on 3,000 random strings and words (Σ excluded)', async () => {
  // Capitals, their lowercase, ASCII lookalikes and the combining dot that İ lowercases into.
  const alphabet = [...'aAiIkKoOáÁãÃöÖİ\u0307\u212A\u212Bå жЖдДéÉ *?[]'];
  let seed = 31774;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const pick = (length: number) => Array.from({ length }, () => alphabet[random(alphabet.length)]).join('');
  for (let i = 0; i < 3_000; i++) {
    const text = pick(1 + random(12));
    const word = pick(1 + random(3))
      .toLowerCase()
      .trim();
    if (!word) continue;
    expect(await matchesInSql(text, word), JSON.stringify({ text, word })).toBe(text.toLowerCase().includes(word));
  }
});
