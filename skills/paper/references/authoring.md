# HTML authoring contract

The canonical [paper.html](../assets/paper.html) is an offline authoring atlas:
all 85 declared patterns, seventeen author-selected visual themes, light/dark
appearance, left navigation, progress, print, exact code copy, responsive SVG
cameras and native subsection anchors. [Product story](../assets/product-story.html)
is a second layout derived from that same atlas, not a replacement. It adds
selective gradient headings, responsibility cards and interactive concept panels.
Components are optional inspiration, not a
requirement to fill every specimen.

The seven files in `templates/` are self-contained HTML drafts generated from
the same atlas and [paper type profiles](paper-types.json). They omit the sample
library and include each type's required h3 coverage under five h2 groups.
Recommended and conditional coverage remain in the profile, not fake-filled
sections. Author actual content and add useful optional depth.

## Structure and editable slots

The embedded `paper-template-contract` is the machine-readable reference.
There are eight metadata fields, five heading/body pairs, `TERMINOLOGY_HTML`,
optional inline `HERO_TITLE_HTML`, and deprecated `FOOTER_HTML`.
Text fields are escaped; HTML fields are explicitly authored
markup. Optional JSON input to `paper.py init --content` maps those exact keys:

```json
{
  "TITLE": "A bounded product direction",
  "DESCRIPTION": "The actual reader outcome",
  "BRAND": "Paper",
  "DEK": "A concise proposed direction with its main qualification.",
  "STATUS": "Proposed",
  "DATE": "Undated",
  "AUDIENCE": "Product and delivery readers",
  "SIDEBAR_NOTE": "Decide which proof to pursue.",
  "SECTION_1_HEADING": "Problem, scope and terminology",
  "SECTION_1_HTML": "<div id=\"problem\"><h3>Problem and scope</h3><p>Actual observed context and explicit non-goals.</p></div>",
  "TERMINOLOGY_HTML": "<table><thead><tr><th scope=\"col\">Term</th><th scope=\"col\">Definition</th></tr></thead><tbody><tr><th scope=\"row\">Proof</th><td>A bounded observation, not release approval.</td></tr></tbody></table>"
}
```

Unspecified content stays visibly marked `[Author: ...]` and cannot pass review.
No dates or owners are invented. HTML slots reject scripts, remote assets and
event-handler injection; escaped code examples remain inert. Preserve source
anchors when editing. For merged coverage use, for example,
`data-paper-covers="method findings"` on an actual authored subsection; do not
add empty aliases to bypass required content.

Keep at most five direct main sections/h2 headings and use h3/h4 for depth.
Inside `#terminology`, use a native heading followed by a real HTML table with
`Term` and `Definition` column headers (`scope="col"`), a `scope="row"` term
header and a meaningful definition in each row. Do not merge cells or hide
material definitions. The generated `#terminology-heading` and existing
authored term/definition IDs remain link targets.

`init` preserves a valid authored terminology table. It also converts
one-to-one legacy `dl`/`dt`/`dd` entries, HTML `<p>` term / `<blockquote>`
definition pairs, and plain-text terms followed by one or more indented
definition lines. Keep formatting, source links and IDs in the HTML inputs;
plain-text input is escaped. Unpaired, empty or ambiguous entries fail rather
than guessing a mapping. When revising a saved paper, keep its facts, links
and IDs as you convert its old terminology to a table. `review` reports
non-table terminology but never rewrites the file.
Every h2/h3/h4 has a stable source-level ID and permalink, even without
JavaScript. Legacy details/summary inputs become native sections; duplicate
summary/heading titles collapse to one while preserving both anchor IDs.
Legacy `FOOTER_HTML` content moves to an ordinary Additional context subsection
in the fifth group. The renderer never silently discards its facts or links.

All six `--template` choices support each of the seven paper types.
Set a human-readable `TITLE` independently of the output filename.
Use optional `HERO_TITLE_HTML` for the same title with safe inline formatting,
for example `A <span class="gradient-text">bounded product direction</span>`.
If only the formatted title is supplied, its visible text becomes the plain
title. Conflicting author slots are rejected. An explicit `--title` overrides
the slots; if its text differs, the old formatted title is not reused.
Without an authored title, `init` uses the selected type's draft title, such
as `Research and investigation draft`. The visible heading, HTML `<title>`,
`paper-title` metadata and Open Graph title agree. Revising a selected paper
does not rename the file, and the HTML title does not control any storage
service's outer preview label. No layout changes semantic coverage.

## Choose a type, layout and theme

Open the [bundled offline Paper chooser](../assets/layout-comparison.html)
in a browser directly from disk. Select any of the seven paper types by reader
outcome, any of the six layouts, and any theme for all six previews at once.
The preview text is always the same fictional parcel-routing case; the chosen
type changes the new-draft command, not the example's content. Follow an
example's section links to inspect its signature at full size. The chooser
neither exports nor saves papers and does not change author-set or skill defaults.
`enriched` (default) is also the [general-purpose authoring atlas](../assets/paper.html);
the [Product Story atlas](../assets/product-story.html) contains its optional component examples.

| Layout and finished example | Choose it when… | Tradeoff |
|---|---|---|
| [`enriched`](../assets/enriched-example.html) | You need a general-purpose paper with a clear, familiar reading shell. | Its neutral opening leaves the emphasis to the author. |
| [`product-story`](../assets/product-story-example.html) | You want to lead with a product idea and an experience readers can picture. | Use concept panels only when they clarify the story. |
| [`editorial-journal`](../assets/editorial-journal.html) | The argument should lead. A large serif cover gives way to a reading measure and a margin aside. | More space for the lead, less density above the fold. |
| [`evidence-atlas`](../assets/evidence-atlas.html) | Readers need to inspect comparable evidence. The compact opening gives way to section labels, a numbered index and parallel exhibits. | Each exhibit needs an honest observation, provenance and limit. |
| [`decision-brief`](../assets/decision-brief.html) | Readers need a choice, its alternatives and consequences. The opening frames the question; the matrix and action/risk bands show the implications. | Don't squeeze a long argument into bands or give a research paper a fabricated recommendation. |
| [`field-notes`](../assets/field-notes.html) | Readers need to follow a sequence or boundary. A notebook spine leads to a diagram, numbered steps and notes. | Only add steps and annotations that help someone follow the system. |

Generate copies of the four signature layouts from the Paper skill directory:

```text
python scripts/paper.py init journal.html --type research-and-investigation --template editorial-journal --content assets/layout-example.json
python scripts/paper.py init atlas.html --type research-and-investigation --template evidence-atlas --content assets/layout-example.json
python scripts/paper.py init brief.html --type research-and-investigation --template decision-brief --content assets/layout-example.json
python scripts/paper.py init notes.html --type research-and-investigation --template field-notes --content assets/layout-example.json
```

In an actual paper, supply your own authored slots; `init` never inserts the
comparison's sample text or controls. Copy only useful markup from the
[sample slots](../assets/layout-example.json):

- Journal: `.journal-spread` wraps `.journal-copy` then a `.journal-aside`. Use
  an actual attributed quotation or a clearly authored observation, not an
  invented quote.
- Atlas: `.atlas-index` is a native ordered list linking to `.atlas-exhibits`
  figures. Keep the comparison in text as well as visual form and include an
  observation and source/limit per exhibit.
- Brief: `.brief-options` wraps a captioned options table with row/column headers
  and optional `.brief-bands`. Keep the actual alternatives, consequences and
  limits; the layout adds no decision text.
- Notes: `.field-procedure` pairs a scalable `.field-boundary` figure with a
  native ordered `.field-steps` list. Give the diagram a title and caption;
  include the ordered textual equivalent, with each `.field-note` following
  its step in the same list item.

Mobile and print keep the source reading order. These patterns are optional
and understandable without scripts; a paper does not need any of them to use a
new layout. Keep the author-only visual chooser out of the finished paper.

### Explicitly restyle a copy

If you still have the exact author slots, use the same type, slots and palette
with another `--template` and a **new output path**. If the HTML is the only
source, or it was edited after generation, copy the actual paper first and
use a generated draft as a reference for the known layout marker, family CSS
and presentation wrappers. Do not copy the specimen's prose or replace the
paper's runtime. Leave ambiguous structure unchanged and flag it. Compare
authored text, facts, metadata (including dates and attribution), historical
IDs, citations and raw source-table bytes before delivering the copy. Never
regenerate over a saved paper or reserialize its source tables. Restyling
invalidates the original hash-bound review receipt; review the new artifact
without treating layout selection as approval or publication.

## Copy components, not sample claims

Browse the atlas's component finder and expand only relevant examples. Copy
the markup plus its associated JSON data/runtime when required. Keep included
code/data properly escaped and all examples honestly labelled.

| Family | Available patterns |
|---|---|
| Narrative | Decision/proposal callouts, takeaways, goals/non-goals, quotes, notices, FAQ, assumptions, decisions, evidence cards, change log, glossary. |
| Technical | Six diagram layouts, complete build-map/inventory, sequence/dependency views, architecture legend, contracts, file trees, YAML/JSON/JavaScript/CLI code, diffs, tabs, request/response and JSON inspectors. |
| Data | Filtering/sorting/column chooser, matrices, metrics, bar/histogram/time-series charts, heatmap, funnel, scorecards and ownership tables. |
| Planning | Horizontal phase roadmap (vertical on phones), calendar/Gantt, milestones, dependencies, scope cards, risk map, kanban, priorities and synthetic what-if/readiness controls. |
| Interaction | Animated artifact lifecycle, stepper, accessible tabs, option cards, interactive product concepts, keyboard help, empty/error/status feedback and reset behavior. |

Legacy footer/persona/disclosure specimens remain author-only inspiration.
They are not the finished paper defaults. Remove the entire optional catalog,
including its palette preview controls, from delivered papers.

Diagrams fit the full world first, including on phones; provide expanded viewing,
fit/reset, keyboard, pinch and pan rather than min-width clipping. Short labels
belong in the diagram, supporting explanations belong in a caption or detail.
Copied SVG IDs, aria references, connectors and `url(#marker)` must stay unique.
The six diagram specimens are examples, not a prescribed architecture.

The artifact viewer is configured by `artifact-viewer-data`; horizontal roadmaps
are data-driven, with stage outcome, deliverables, prerequisites and exit proof.
Keep playback, stage selection and scenario changes browser-local and synthetic.
Never imply their controls start a service, upload files, grade real output,
approve gates or change a schedule.

## Theme, layout and reader defaults

Set a draft's `paper-default-palette` with `paper.py init --palette` using a
[theme preset ID](theme-presets.json). Azure remains the default. Alongside the
original twelve, try Electric Cobalt (`electric`), Festival Magenta (`festival`),
Executive Gold (`executive`), Midnight Navy (`midnight`) or Playful Citrus
(`citrus`). The chooser's theme is temporary and changes every preview together;
only the separate author catalog has palette default/export controls. Finished
readers can switch light/dark appearance, not palette or persona. They keep
print/PDF, progress, back-to-top and mobile Contents.

The atlas's author configuration exports the configured, self-contained source.
Export normalizes injected controls/cameras so reopening does not duplicate them.
Do not export a reader's expanded temporary state as an author requirement.
Themes change color, offline system-font stacks, spacing,
header/metadata placement and card/table density through CSS. They do not change
HTML structure, content, controls or reading order. The left navigation stays
left. Every treatment uses a 1,040px maximum reading column and a 1,560px shared
document/topbar container, with a 210px left rail and 36px gap. Desktop side
padding is 32px, 901–1100px uses 24px, and phones use 20px. Heading/body/table
edges remain left-aligned. Desktop metadata rails become stacked headers on phones.
Code and SVG labels keep their stable technical fonts. Print keeps a readable
single-column layout with the chosen typography.

The [theme preset data](theme-presets.json) defines these treatments:
editorial Forest/Rose, studio Plum, briefing Ember/Slate/Graphite, technical
Indigo, spacious Ocean, book/field-guide Olive/Terracotta/Sand, and the five
stronger palettes above. Azure retains the balanced default. These are style
choices, not mandatory paper-type assignments.
Keep source defaults, reduced motion, mobile fit and safe storage fallback.

Use ordinary visible native subsections, not reader-level attributes or
collapsible sections. Keep the primary navigation to the five main groups;
subsections have their own permanent source anchors. Detailed inventories,
code and evidence remain available without selecting a persona or running JS.
Only genuine exhaustive reference material may use `data-paper-reference="true"`
to stay outside the core-word budget. This is visible content, not a hidden
argument or an exemption from author review.

When adapting an existing paper, preserve exact wording, tables, evidence
qualifications, references, authorship, revision dates and old deep links.
Use existing source IDs or invisible aliases rather than breaking shared links.
Do not add footer content or a cloud-preview troubleshooting paragraph.

## Browser and saved-copy behavior

The shared runtime rebuilds generated heading links, code wrappers, diagram
controls and artifact stages idempotently. It clears stale dialog content and
mobile Gantt controls before rebuilding saved HTML. Configured export preserves
source-level anchors and resets only transient interaction state.

Fragment clicks in sandboxed `about:srcdoc` stay inside the paper rather than
resolving against the preview host. ResizeObserver callbacks coalesce geometry
writes onto animation frames; disposing a diagram also cancels pending frames.
Never suppress browser resize warnings. Verify actual `window.error` events
in addition to Playwright page exceptions and console output.

## Regeneration and validation

```text
python "<skill-base>\scripts\paper.py" templates --check
python "<skill-base>\scripts\paper.py" themes --check
python "<skill-base>\scripts\paper.py" themes
python "<skill-base>\scripts\paper.py" templates
```

When intentionally changing theme presets, build their CSS/embedded contract
with `themes`, then run `templates` to update the seven starters, the derived
Product Story atlas, the six matched examples and the chooser catalog.
`reading.css` and `product-story.css` are embedded in paper HTML by the same
generator. The chooser and the examples it links to need only their bundled
local files. Normal paper creation never rebuilds the atlas or chooser.
Final papers still need the [integrated light review](review.md), not just a
successful generation or a format check.
