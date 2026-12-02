---
'@mastra/core': patch
---

Fixed durable agent runs failing when several Mastra instances in one process share a pubsub. A step could run on an instance that did not start the run and fail with `computeStateSignal requires Mastra memory with an active resourceId and threadId`, or leave the stream open without finishing.

Steps of a run now execute on the instance that started it while that instance's workers are running. When it has no workers or stops them, a sibling instance finishes the run using state rebuilt from storage, the same way a worker in another process does.
