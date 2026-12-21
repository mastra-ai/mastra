// Loads the TypeScript worker module through tsx's explicit import API. Passing `--import tsx` to the worker
// skips loader registration inside user workers on some supported Node versions (for example Node 22.19).
import { tsImport } from 'tsx/esm/api'

await tsImport('./html-processor-worker.ts', import.meta.url)
