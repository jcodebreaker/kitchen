# Dashboard restyle, and filters for the Inbox

**Status.** Proposed, 2026-12-01. The user chose the redesign: `docs/mockups/sous-chef-live-v5.html` (v3 polished: fonts, palette, one button system, duplication removed; references in the Mobbin collection "Kitchen dashboard references"). This step builds after ADRs 0045–0047 land. It supersedes ADR 0013's "system font stack, nothing to load".

## Why

- **The user prefers the redesign.** It takes its direction from Linear's dense grouped lists, the agent threads in Manus and Perplexity, and Vercel's step view.
- **The outer loop can't filter or sort.** There is no way to filter or sort Inbox items, and no search.
- **Running agents don't scan at a glance.** The inner loop's rows show one line per job. With work streams (ADR 0047), one job has several agents working, and the person wants to see each of them without opening the job.

## Decision

1. **The visual language comes from the v5 mock-up.**
   - **Palette: Graphite** (the user's pick, 2026-12-01; `html[data-pal="graphite"]` in v5). It uses neutral greys with an ink accent for primary actions and running, orange for "needs you", green for done, and red for blocked or failed, each in a light and a dark set. The earlier violet + citron was dropped because it read as an AI-tool brand.
   - **Type:** Hanken Grotesk for text, with tabular figures for counts, costs and times. JetBrains Mono is used only for ids, file paths, code and the terminal. Geist was rejected by the user.
   - The tokens are defined once in `:root`, with light and dark sets, replacing today's tokens.
   - The behaviour and the information stay as they are; this is a restyle plus the items below.
2. **Fonts ship inside Kitchen.** Hanken Grotesk and JetBrains Mono (both SIL OFL) are vendored as woff2 under `dashboard/fonts/` and served by the dashboard server. They are never loaded from Google Fonts, so the dashboard still makes no outside requests. The system stack is the fallback.
3. **Inner loop.**
   - Each running agent of a job gets its own line under the job title, with a small coloured badge (B1, B2, QA, RV) and its live line. Clicking a line opens that agent's conversation (ADR 0045).
   - The stage name and the six-segment track sit on the right.
4. **Job panel.**
   - One vertical path, with upcoming stages ghosted and work streams nested under Build.
   - Sous-chef notes sit on the path's rail. Its questions appear as citron cards with an answer box (ADR 0046).
5. **Conversation.**
   - Tool calls are compact chips, grouped, with diff counts.
   - Your messages are bubbles marked "Saved on job", with a pill for the delivery state.
   - There are four quick prompts.
6. **Inbox gets filters, sort and search.**
   - Filter pills with checkable menus: source (GitHub, Slack, Pasted), status (New, Proposed, Held), priority and label.
   - Sort: newest, priority, or source, with group headers.
   - A search field.
   - Triage proposals inline; Run, Hold and Remove; multi-select with a floating selection bar; Undo.
   - The filter state is kept per repo, in the browser only.
7. **Sous-chef** gets a small card at the foot of the sidebar: alive or not, last note, and a button to open its terminal. It is the only place that shows Sous-chef's status (no duplicate in the footer).
8. **One button system** (from v5): 28 px (24 px small), 7 px radius; secondary, primary, needs-you, tinted, ghost and danger, each with hover, pressed and focus states. Filter chips, segmented controls, inputs, menus and the composer share those metrics.
9. **Kept from today:** the List and Board views, the hide-sidebar button and search. The mock-up dropped them for space, but the user has never asked to remove them. They are restyled, not removed.
10. **At 1024 px and below,** the panel overlays the list, as on phones, and the back button returns to the list.

## Not chosen

- **Google Fonts.** It breaks the "no outside requests" promise and doesn't work offline.
- **Restyling during the waves.** The user chose to do it after, so the builders don't redo work.

## Consequences

- The dashboard bundle grows by the font files (about 150 KB).
- The README screenshots and the video go stale and need retaking.
- The mock-up's interactions are the acceptance list. A builder checks each one in the browser, in both themes, at 1280, 1440 and 1024.
