---
'mastracode': patch
---

`mastracode <command> --help` now prints the usage of every command that `mastracode --help` lists. Before, `mastracode login --help` failed with an unknown-option error, and `mastracode plugin scaffold --help` created a plugin in a directory named `--help`. `mastracode resume --help` now prints the help instead of trying to resume a thread named `--help`.
