# Like That motion and design

This reference implementation is being refined from the user’s browser comments. The current annotation-button placement is a review trial.

- Keep the wordmark, Inspiration/Prototype tabs and Import in the header. Center the tabs between the wordmark and Import. Center ratings beneath the image, with Annotate at the left and Skip at the right. The wordmark uses locally bundled Geist Sans at weight 800 with native glyphs, green initial l and t letters, and no trailing period. Reference titles and arrow navigation are omitted. Zoom is omitted at the user’s request.
- Import opens the native local image picker directly, with a trailing folder icon; selection imports automatically.
- Start prototyping becomes available after the first saved review. There is no separate early-start action.
- Inspiration is discovered from the launch brief using the full source catalogue. Prefetch when two examples remain; show truthful requested/working states and the available exact-chat handoff when waiting. Never leave inspiration at a terminal All caught up state.
- Let the image lead. Keep one image, its rating, notes and regions aligned in a readable, width-capped workspace.
- Use quiet provenance and status, a consistent semantic color for selection, tabular counters, and clearly visible keyboard focus.
- Annotations use a nonmodal inline editor with a cropped image preview, Add annotation/Save labels, and X/Escape dismissal. Show an Annotations collection with crop thumbnails. Keep coordinates internal. Guidance focus deselects the drawing tool; retain the crosshair while drawing.
- Keep the header, image stage and review controls stable when ratings, save state, delivery or region selection change.
- An inspiration rating saves and then advances. Save & next also advances notes-only or annotation-only feedback and remembers completion after reload, without starting prototyping. Skip discards only a new draft. Guidance and regions save before advancing. Prototype ratings remain on the same screenshot. Never animate evidence coordinates or move a user's note to another image.
- Use immediate state changes. Optional color/opacity transitions may take 120–160 ms. Add spatial motion only inside `prefers-reduced-motion: no-preference`.
- Work may use a steady dot with a breathing halo; reduced motion retains the steady dot. Avoid decorative motion and perpetual movement elsewhere.
- Use the same review controls for reference images and frozen prototype screenshots. Keep live prototype code on a separate origin without access to session credentials.
- Verify compact width, long notes, missing media, save failures, disconnection, old revisions and keyboard operation.

CSS reference read before implementation: https://good-css.com/ (11 November 2026): intrinsic layout, visible focus, hover capability queries, opt-in motion.
