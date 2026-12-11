# #103 console designs

Source of the final design the console pages of #103 are built from: [Console design](https://claude.ai/artifact/Xow8HwJkgcgwqAaukoDyH1), version 1796954291-3e98, which merged the earlier runner and job design (FV7oV6HmZf63ByWx6PDGCG, version 1796915168-7587) into its 開發 section.

| Folder     | Pages                                              |
| ---------- | -------------------------------------------------- |
| `console/` | Shell and navigation, overview, tasks, task, chats |
| `runner/`  | Jobs, job detail, runners                          |
| `develop/` | `/develop` ticket list and ticket                  |

Each `*.dc.html` file is one artboard of the design canvas; `console/canvas.json` lists every artboard and note. The large files (`Shell`, `Overview`, `Tasks`, `Task`, `Chat`, `JList`, `JDetail`, `RList`) hold the screens; the small ones set the state each artboard shows. The top bar the design draws on the job and runner pages (runner states, pending count, clock) is sample data; the console shows the real values. The `/develop` artboards are the 開發 section's copy of the design the pages were built from in #60. Only the artboards whose state differs from another are kept here; `console/canvas.json` names every artboard and the props it sets.
