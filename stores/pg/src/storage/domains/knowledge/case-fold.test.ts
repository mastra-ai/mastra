import { Pool } from 'pg';
import { afterAll, expect, it } from 'vitest';

import { connectionString as defaultConnectionString } from '../../test-utils';

import { knowledgeSearchRegex } from './pages';

// Under "C", PostgreSQL's lower() folds ASCII only, and under other locales it doesn't fold every
// capital JavaScript folds (the Kelvin sign) (#31774). knowledgeSearchRegex must give the same answer as
// JavaScript's toLowerCase().includes(word), which the in-memory store uses.
const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
afterAll(() => pool.end());

const matchesInSql = async (text: string, word: string, collation = 'C') => {
  const result = await pool.query(`SELECT lower(($1::text COLLATE "${collation}") COLLATE "C") ~ $2 AS hit`, [
    text,
    knowledgeSearchRegex(word),
  ]);
  return result.rows[0]!.hit === true;
};

it('matches like JavaScript lowercasing for named non-ASCII capitals, whatever the collation', async () => {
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
    ['a.b*c(d)[e]{f}|g^h$+?\\', '.b*c(d)[e]{f}|g^h$+?\\', true],
    ['axb', '.b', false],
    ['i\u0307'.repeat(4), 'i\u0307'.repeat(4), true],
    ['İi\u0307İi\u0307', 'i\u0307'.repeat(4), true],
  ];
  const { rows } = await pool.query(`SELECT datcollate FROM pg_database WHERE datname = current_database()`);
  for (const collation of ['C', 'default']) {
    for (const [text, word, hit] of cases) {
      expect(text.toLowerCase().includes(word), `${text} / ${word} in JS`).toBe(hit);
      expect(
        await matchesInSql(text, word, collation),
        `${text} / ${word} under ${collation} (${rows[0]?.datcollate})`,
      ).toBe(hit);
    }
  }
});

it('agrees with JavaScript on 3,000 random strings and words (Σ excluded)', async () => {
  // Capitals, their lowercase, ASCII lookalikes and the combining dot that İ lowercases into.
  const alphabet = [...'aAiIkKoOáÁãÃöÖİ\u0307\u212A\u212Bå жЖдДéÉ \\%_.*?[](){}|^$+'];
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
