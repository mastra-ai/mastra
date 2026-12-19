import { describe } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { restoreContract } from './restore-contract';

describe('protected ordinary deletion groups in memory', () => {
  restoreContract(async () => (await new InMemoryStore().getStore('knowledge'))!);
});
