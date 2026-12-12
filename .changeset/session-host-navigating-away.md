---
'@mastra/playground-ui': minor
---

Added an optional `isNavigatingAway()` to `SessionHost`, read when called: whether the person is headed to another page than the one the session view shows. While it returns true, the session view skips the URL replaces it makes on its own, such as a started session opening its thread, so someone who clicked elsewhere while their session started stays where they went. Hosts that leave it out keep today's behavior.
