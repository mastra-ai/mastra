// Registers the TypeScript loader before importing the worker module. Passing `--import tsx` to the worker
// skips registration inside user workers on some supported Node versions (for example Node 22.19).
import { register } from 'tsx/esm/api'

register()

await import('./html-processor-worker.ts')
