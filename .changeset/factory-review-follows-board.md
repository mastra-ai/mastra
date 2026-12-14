---
'@mastra/factory': patch
---

Factory now asks before reviewing a pull request opened by its GitHub app, unless the review phase starts on its own (`autoStart`). Before, any pull request authored by Factory's bot started a review without approval. A second Factory sharing the same GitHub app, such as a local `factory:dev` setup, treated every pull request the other one opened as its own and started reviewing all of them. Pull requests on cards a person started still continue without asking.
