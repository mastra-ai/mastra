---
'@mastra/playground-ui': minor
---

Added several subscriptions per provider to the Factory model settings. A connected Claude Pro/Max, ChatGPT, GitHub Copilot or SuperGrok provider offers **Add another account** until 10 are connected. From two accounts on, each has its own row, named by its email or by **Rename**, with **Remove account**, and **Sign in again** once its sign-in has expired. A renamed account shows its email under the name.

A provider with a single subscription shows its name and email under the provider, and offers **Rename account** in its menu. The rename dialog says which account it is: "Signed in as work@example.com."

Signing in to an account already connected shows "work@example.com is already signed in. Its sign-in was renewed, and no account was added." The session transcript shows a notice when a request moves to another subscription.
