---
'@mastra/factory': patch
---

Fixed run bindings that outlived the 24-hour stale-binding cleanup forever after their session was deleted. The cleanup now revokes an old binding whose session no longer exists, even when its card is still in the phase it works or the session reported waiting on a person, unless a run is still live on it. Bindings whose session still exists keep their current protection across restarts and while waiting on a person.
