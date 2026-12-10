import { InMemoryStore } from '../../../storage/mock';
import { describeSiblingInstanceCases } from '../test-utils/sibling-instance-cases';

describeSiblingInstanceCases({ createStorage: async () => new InMemoryStore() });
