import { InMemoryStore } from '../../storage/mock';
import { createHostSearchTests } from './host-search-fixtures';

createHostSearchTests(() => new InMemoryStore());
