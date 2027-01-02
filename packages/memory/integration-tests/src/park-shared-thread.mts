import { setup } from './shared-thread-agent';

const t = setup(process.argv[2]!, [{ call: 'c1' }, { text: 'Answer B' }], process.argv[3] === 'true');
const id = await t.ask('Question A');
await t.ask('Question B');
await t.storage.close();
process.stdout.write(id);
