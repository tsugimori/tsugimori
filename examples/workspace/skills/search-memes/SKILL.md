---
name: search-memes
description: Find and send a meme image, including SpongeBob frames.
---

1. For SpongeBob requests, search `/references/spongebob/captions.tsv` with `exec.run` and grep
   (the sandbox has no rg). Columns: caption, episode, image URL, characters, speaker, scene.
   Filter on characters, speaker and scene for a specific character or mood; these columns
   already describe the frame, so there is no need to open the image or look up scripts.
2. Pass the image URL from the matching row to `send.image`.
3. If no row fits, or the request is not about SpongeBob, search the web and pass a direct
   image URL to `send.image`.
4. Send the image together with the text; if the image cannot be sent, reply with text only.
