import { MockStore } from '../../storage/mock';
import { describeStepClaimCases } from './test-utils/step-claim-cases';

const storage = new MockStore();

describeStepClaimCases({ getStorage: () => storage, stepGuards: false });
