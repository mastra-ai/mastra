---
'@mastra/playground-ui': patch
---

Fixed the Factory chat composer when its model can't be picked yet or isn't configured. The model label showed in oversized text that wrapped onto two lines and covered the placeholder on phones. The model picker now keeps its size and place, disabled, and says why. The composer also makes room for the placeholder when the model name loads late.
