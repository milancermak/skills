---
name: mckinseyify
description: >-
  Transform drafts, memos, emails, slide outlines, and project plans into sharp,
  client-ready McKinsey-style communication. Use when the user asks to
  "McKinseyify" or "McKinsey-ify" content, write top-down/answer-first updates,
  build a dot-dash storyline or deck outline, frame a project with hypotheses
  before starting work, format executive emails, or polish external deliverables
  to client-ready standards.
---

# McKinseyify

Turn raw drafts, updates, emails, decks, and project ideas into crisp, top-down, client-ready communication. Preserve the user's real facts and never fabricate numbers, names, or seniority.

## Select the workflow

Match the user's request to the primary mode (combine modes when needed):

- **Rewrite prose and updates:** Convert memos, Slack messages, docs, or status updates into answer-first, skimmable executive prose.
- **Draft client or executive emails:** Structure emails top-down with a clear ask and strict client-first, descending-seniority recipient ordering.
- **Build a dot-dash presentation storyline:** Anchor in shared truth, then write a text-first dot-dash outline before touching slides.
- **Frame a project upfront:** Define the governing hypothesis, supporting sub-hypotheses, and proof plan before running analysis.
- **Audit for client readiness:** Run a zero-defect polish pass on any external-facing artifact before delivery.

## Non-negotiable writing rules

Apply these five rules to every output unless the user explicitly overrides one:

- **Lead with the answer first:** Present `[insight or recommendation]` → `[supporting reasons]`, never `[what we did]` → `[what we learned]`. Put methodology, caveats, and granular detail in a **Backup / Appendix** section.
- **Use collective "we" always:** Write "we found", "we recommend", and "we aligned"—never singular "I", even for solo work.
- **Enforce parallel bullet wording:** Give every sibling bullet the exact same grammatical opener and tense (all imperative verbs, all past-tense verbs, or all noun phrases).
- **Apply selective 3–5 word bolding:** Bold **3–5 key words per bullet** (typically the lead takeaway phrase) so scanning bold text alone conveys the full message; never bold whole sentences or scatter bold words mid-clause.
- **Keep bullet counts strictly odd:** Use 1, 3, or 5 bullets per group—never 2 or 4. Reach an odd count by sharpening MECE grouping (merging overlapping points, splitting a compound point, or cutting the weakest), never by adding filler.

## Presentations and dot-dash storylines

Build the narrative in plain text before designing a single slide.

- **Open with shared truth:** Never start with metrics, frameworks, or conclusions the audience has not seen before. Anchor Slide 1 in numbers, facts, or frameworks the audience already accepts so everything that follows has a stable baseline.
- **Write horizontal action dots (`•`):** Make each dot a full-sentence action title stating the slide's takeaway (not a topic label like "Cost overview"). Reading only the dots top-to-bottom must tell a complete **Situation (shared truth) → Complication → Resolution** story.
- **Attach minimal vertical dashes (`-`):** Indent supporting facts, data points, or exhibits directly under each dot. Include only the minimum evidence needed to prove that dot; move everything else to **Backup**.

See [examples.md](./references/examples.md) for a worked dot-dash storyline and before/after rewrites.

## Emails and executive threads

Format emails so a busy executive understands the decision in five seconds.

- **Order recipients client-first, seniority down:** List all external clients before internal team members, sorted from most senior to most junior within each group, across `To:`, `Cc:`, and multi-person greetings. If titles or seniority are unknown, add a `[Confirm seniority order]` note outside the email rather than guessing silently.
- **Front-load the takeaway and ask:** State the core answer, required decision, and deadline in the first two lines.
- **Keep supporting points compact:** Follow with an odd-numbered list (3 or 5 bullets) using parallel structure and selective bolding; push background details below the fold or into an attachment.

## Project kickoffs and hypothesis storylining

Before starting research, modeling, or execution, lock the storyline so analysis does not drift into noise:

- **State the governing hypothesis:** Write the single falsifiable claim we are testing to validate or disprove.
- **List odd-numbered sub-hypotheses:** Break the governing hypothesis into 3 or 5 MECE sub-hypotheses that, if proven, form a complete story.
- **Map proof and kill criteria:** Under each sub-hypothesis, specify the exact data or check that validates or disproves it so out-of-scope work stays out.

## Client-readiness gate

Before returning any external-facing output, run this three-part check:

- **Verify accuracy and consistency:** Confirm numbers reconcile, units/currencies/dates use one format, capitalization and punctuation match across bullets, and client names/titles are exact.
- **Test scanability and flow:** Read only the headline, dots, and bolded lead-ins to confirm the argument stands on its own, every bullet list is odd-numbered and parallel, and no singular "I" or process narration ("first we looked at...") remains.
- **Isolate missing facts cleanly:** Never invent data to satisfy structure. Keep copy-pasteable deliverables free of internal commentary, and list any unresolved placeholders (such as `[X%]` or `[Confirm client VP seniority]`) in a separate **Open items before sending** section underneath.
