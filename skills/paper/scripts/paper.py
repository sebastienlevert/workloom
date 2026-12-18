"""Offline paper scaffolding and a hash-bound, type-aware pre-delivery review."""

import argparse
from dataclasses import dataclass, field
import hashlib
import html
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import sys
import unicodedata
from urllib.parse import unquote, urlsplit

BASE = Path(__file__).resolve().parents[1]
VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}
NON_PROSE = {"script", "style", "pre", "code"}
BLOCKED = {"base", "embed", "foreignobject", "iframe", "img", "image", "link", "meta", "object", "script", "style", "form"}
CSS_ATTRIBUTES = {"style", "fill", "stroke", "filter", "mask", "clip-path", "marker-start", "marker-mid", "marker-end", "cursor", "color-profile"}
PLACEHOLDER = re.compile(r"\{\{[A-Z][A-Z_0-9]*\}\}|\[Author:[^\]]*\]")
TERM_TABLE_HEADER = '<thead><tr><th scope="col">Term</th><th scope="col">Definition</th></tr></thead>'
TERM_TABLE_DRAFT = ('<table>' + TERM_TABLE_HEADER + '<tbody><tr><th scope="row">[Author: Actual term]</th>'
                    '<td>[Author: Definition, distinction and material limit]</td></tr></tbody></table>')
LEGACY_PALETTES = ("azure", "forest", "plum", "ember", "slate", "rose", "ocean", "indigo", "olive", "terracotta", "graphite", "sand")
FAMILY_NAMES = {
    "editorial-journal": "Editorial journal",
    "evidence-atlas": "Evidence atlas",
    "decision-brief": "Decision brief",
    "field-notes": "Field notes",
}
LAYOUTS = {"enriched": "paper.html", "product-story": "product-story.html",
           **{layout: f"{layout}.html" for layout in FAMILY_NAMES}}
FAMILY_EXAMPLE_TYPE = "research-and-investigation"
LAYOUT_EXAMPLES = {
    "enriched": ("Enriched", "enriched-example.html", "A flexible reading shell for general-purpose papers. Use optional components only when they help.", "sources", "Inspect the sources"),
    "product-story": ("Product story", "product-story-example.html", "Lead with a product concept and the experience it changes. Use this when the concept matters more than a formal decision.", "summary", "Read the overview"),
    "editorial-journal": (FAMILY_NAMES["editorial-journal"], "editorial-journal.html", "Lead with the argument. Give up some density for a longer narrative rhythm and a margin aside.", "scope", "Read the aside"),
    "evidence-atlas": (FAMILY_NAMES["evidence-atlas"], "evidence-atlas.html", "Make comparison easy to inspect. Use a compact opening and allow room for exhibits and their limits.", "exhibit-pair", "Inspect the exhibits"),
    "decision-brief": (FAMILY_NAMES["decision-brief"], "decision-brief.html", "Frame a choice and its implications clearly. Avoid squeezing a long argument into bands.", "route-options", "Compare the options"),
    "field-notes": (FAMILY_NAMES["field-notes"], "field-notes.html", "Trace a sequence or boundary. Use the extra labels only when a reader needs the steps.", "route-trace", "Follow the trace"),
}


@dataclass
class Node:
    tag: str
    attrs: dict
    start: int
    parent: object = None
    end: int = 0
    open_end: int = 0
    text: list = field(default_factory=list)

    def ancestors(self):
        node = self.parent
        while node:
            yield node
            node = node.parent

    def inside(self, other):
        return self is other or any(node is other for node in self.ancestors())


class Document(HTMLParser):
    def __init__(self, source):
        super().__init__(convert_charrefs=True)
        self.source = source
        self.lines = [0]
        for match in re.finditer("\n", source):
            self.lines.append(match.end())
        self.nodes, self.stack, self.data = [], [], []
        self.feed(source)
        self.close()

    def position(self):
        line, column = self.getpos()
        return self.lines[line - 1] + column

    def handle_starttag(self, tag, attrs):
        start = self.position()
        node = Node(tag, dict(attrs), start, self.stack[-1] if self.stack else None)
        node.end = node.open_end = start + len(self.get_starttag_text())
        self.nodes.append(node)
        if tag not in VOID:
            self.stack.append(node)
        elif tag == "br":
            self.handle_data(" ")

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID:
            self.stack.pop()

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index].tag == tag:
                self.stack[index].end = self.source.find(">", self.position()) + 1
                del self.stack[index:]
                break

    def handle_data(self, text):
        self.data.append((text, tuple(self.stack)))
        for node in self.stack:
            node.text.append(text)

    def by_id(self, identifier):
        return next((node for node in self.nodes if node.attrs.get("id") == identifier), None)

    def metadata(self, name, attribute="name"):
        return next((node.attrs.get("content", "") for node in self.nodes
                     if node.tag == "meta" and node.attrs.get(attribute) == name), "")

    def prose(self, node, overview=False):
        return " ".join(text for text, stack in self.data if node in stack and not any(
            item.tag in {"script", "style", "h1", "h2", "h3", "h4"} or
            (overview and item.tag in {"details", "pre", "code"}) for item in stack)).strip()


def catalog():
    return json.loads((BASE / "references" / "paper-types.json").read_bytes().decode("utf-8"))


def theme_catalog():
    return json.loads((BASE / "references" / "theme-presets.json").read_text(encoding="utf-8"))


def theme_name(preset):
    return preset.get("name", preset["id"].title())


def option(value, label, **data):
    attrs = "".join(f' data-{key}="{html.escape(text, quote=True)}"' for key, text in data.items())
    return f'<option value="{html.escape(value, quote=True)}"{attrs}>{html.escape(label)}</option>'


def children(document, parent):
    return [node for node in document.nodes if node.parent is parent]


def direct_text(document, parent):
    return any(text.strip() for text, stack in document.data if (stack[-1] if stack else None) is parent)


def plain_label(text):
    return " ".join((text or "").split())


def hidden_node(node):
    attrs = node.attrs
    return (node.tag in {"script", "style", "template", "noscript"} or "hidden" in attrs or "inert" in attrs
            or (attrs.get("aria-hidden") or "").lower() == "true"
            or re.search(r"(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|"
                         r"content-visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?)\s*(?:!important\s*)?(?:;|$)",
                         attrs.get("style") or "", re.I))


def visible_label(document, node=None):
    return plain_label("".join(
        text for text, stack in document.data
        if (node is None or any(item is node for item in stack)) and not any(map(hidden_node, stack))))


def term_table_issue(document, table):
    table_nodes = {"table", "caption", "thead", "tbody", "tr", "th", "td"}
    if any(node.tag in table_nodes and node.end == node.open_end and node.inside(table) for node in document.nodes):
        return "Close the terminology table and each table element explicitly."
    groups = children(document, table)
    if groups and groups[0].tag == "caption":
        groups = groups[1:]
    if [node.tag for node in groups] != ["thead", "tbody"] or direct_text(document, table):
        return "Use a terminology table with a header and a body."
    head, body = groups
    header_rows, rows = children(document, head), children(document, body)
    if len(header_rows) != 1 or header_rows[0].tag != "tr" or direct_text(document, head):
        return "Use one terminology header row with Term and Definition columns."
    heading = header_rows[0]
    headers = children(document, heading)
    if ([(cell.tag, cell.attrs.get("scope"), visible_label(document, cell).casefold()) for cell in headers]
            != [("th", "col", "term"), ("th", "col", "definition")] or direct_text(document, heading)):
        return "Use Term and Definition column headers with scope=\"col\"."
    if not rows or direct_text(document, body):
        return "Add at least one terminology row with a nonempty term and definition."
    structure = [table, head, body, heading, *headers]
    for row in rows:
        cells = children(document, row)
        if (row.tag != "tr" or direct_text(document, row) or [cell.tag for cell in cells] != ["th", "td"]
                or cells[0].attrs.get("scope") != "row" or any(not visible_label(document, cell) for cell in cells)):
            return "Each terminology row needs one nonempty term (scope=\"row\") and one nonempty definition, both visible."
        structure.extend([row, *cells])
    if (any("hidden" in node.attrs or node.attrs.get("aria-hidden") == "true" or "role" in node.attrs
            or any(node.attrs.get(key, "1") != "1" for key in ("colspan", "rowspan")) for node in structure)
            or any(node.tag == "table" and node is not table and node.inside(table) for node in document.nodes)):
        return "Keep terminology cells visible, unmerged and in a single semantic table."
    return None


def normalize_terminology(source):
    document = Document(source)
    roots = children(document, None)
    if len(roots) == 1 and roots[0].tag == "table" and not direct_text(document, None):
        issue = term_table_issue(document, roots[0])
        if issue:
            raise ValueError(issue)
        return source

    def attrs(node, exclude=()):
        return "".join(f' {key}="{html.escape(value or "", quote=True)}"'
                       for key, value in node.attrs.items() if key not in exclude)

    def content(node):
        end = source.rfind("</", node.open_end, node.end)
        if end < 0:
            raise ValueError("Close each term and definition before the next entry.")
        return source[node.open_end:end]

    def row(term, definition, row_attrs="", term_attrs="", definition_attrs=""):
        return f'<tr{row_attrs}><th scope="row"{term_attrs}>{term}</th><td{definition_attrs}>{definition}</td></tr>'

    rows = []
    table_attrs = ""
    if len(roots) == 1 and roots[0].tag == "dl" and not direct_text(document, None):
        legacy = roots[0]
        entries = children(document, legacy)
        groups = entries if entries and all(node.tag == "div" for node in entries) else [legacy]
        if direct_text(document, legacy):
            raise ValueError("Put each legacy term and its definition in a dt/dd pair.")
        table_attrs = attrs(legacy, {"role"})
        for group in groups:
            pairs = children(document, group)
            if direct_text(document, group) or not pairs or len(pairs) % 2 or (group is not legacy and len(pairs) != 2):
                raise ValueError("Legacy terminology requires one dt and one dd per term.")
            for term, definition in zip(pairs[::2], pairs[1::2]):
                if (term.tag, definition.tag) != ("dt", "dd"):
                    raise ValueError("Legacy terminology requires one dt and one dd per term.")
                rows.append(row(content(term), content(definition), attrs(group, {"role"}) if group is not legacy else "",
                                attrs(term, {"scope", "role"}), attrs(definition, {"role"})))
    elif roots and not direct_text(document, None) and len(roots) % 2 == 0:
        for term, definition in zip(roots[::2], roots[1::2]):
            if (term.tag, definition.tag) != ("p", "blockquote"):
                raise ValueError("Use a terminology table, dt/dd pairs, or paragraph/blockquote pairs.")
            rows.append(row(content(term), source[definition.start:definition.end], term_attrs=attrs(term, {"scope", "role"})))
    elif not roots:
        entries = []
        for line in source.splitlines():
            if not line.strip():
                continue
            if line[0].isspace() and entries:
                entries[-1][1].append(line.strip())
            elif not line[0].isspace():
                entries.append((line.strip(), []))
            else:
                raise ValueError("An indented definition must follow a term.")
        if not entries or any(not definition for _, definition in entries):
            raise ValueError("Use a terminology table or follow each plain-text term with an indented definition.")
        rows = [row(html.escape(term), html.escape(" ".join(definition))) for term, definition in entries]
    else:
        raise ValueError("Use a terminology table, dt/dd pairs, or unambiguous indented definitions.")
    result = f"<table{table_attrs}>" + TERM_TABLE_HEADER + "<tbody>" + "".join(rows) + "</tbody></table>"
    normalized = Document(result)
    issue = term_table_issue(normalized, normalized.nodes[0])
    if issue:
        raise ValueError(issue)
    return result


def paper_type(identifier):
    return next((item for item in catalog()["types"] if item["id"] == identifier), None)


def json_script(source, identifier):
    node = Document(source).by_id(identifier)
    if not node:
        raise ValueError(f"Missing template contract: {identifier}")
    return json.loads("".join(node.text))


def replace_node(source, identifier, content):
    node = Document(source).by_id(identifier)
    if not node:
        raise ValueError(f"Missing template component: {identifier}")
    return source[:node.start] + content + source[node.end:]


def native_sections(source):
    """Keep authored content/IDs while replacing legacy disclosure markup."""
    document = Document(source)
    for node in sorted((node for node in document.nodes if "heading-anchor" in (node.attrs.get("class") or "").split()),
                       key=lambda node: node.start, reverse=True):
        source = source[:node.start] + source[node.end:]
    document = Document(source)
    main = document.by_id("paper")
    if not main:
        raise ValueError("Declare main#paper before normalizing subsections.")
    used = {node.attrs["id"] for node in document.nodes if node.attrs.get("id")}
    patches = []

    def unique(value):
        candidate, index = value, 2
        while candidate in used:
            candidate = f"{value}-{index}"
            index += 1
        used.add(candidate)
        return candidate

    def slug(value):
        value = unicodedata.normalize("NFKD", value).encode("ascii", "ignore").decode()
        return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-") or "subsection"

    def link(identifier, title):
        return f'<a class="heading-anchor" href="#{html.escape(identifier, quote=True)}" aria-label="Link to {html.escape(title, quote=True)}">#</a>'

    def heading(level, identifier, title):
        return f'<h{level} id="{html.escape(identifier, quote=True)}">' + html.escape(title) + link(identifier, title) + f"</h{level}>"

    def aliases(node, identifier):
        return "".join(f'<span id="{html.escape(child.attrs["id"], quote=True)}" class="paper-legacy-anchor" aria-hidden="true"></span>'
                       for child in document.nodes if child.inside(node) and child.attrs.get("id") and child.attrs["id"] != identifier)

    removed_headings = set()
    for node in [node for node in document.nodes if node.inside(main) and node.tag in {"details", "footer"}]:
        summary = next((child for child in document.nodes if child.parent is node and child.tag == "summary"), None)
        title = "".join(summary.text).strip() if summary else "Additional context"
        title = title or "[Author: Subsection heading]"
        repeated = next((child for child in document.nodes if child.parent is node and child.tag in {"h3", "h4"}), None)
        repeated = repeated if summary and repeated and "".join(repeated.text).strip() == title else None
        identifier = (summary.attrs.get("id") if summary else None) or (repeated.attrs.get("id") if repeated else None) or unique(slug(title) + "-heading")
        section_id = node.attrs.get("id") or unique(slug(title))
        level = 4 if any(parent.tag == "details" for parent in node.ancestors()) else 3
        attrs = {key: value for key, value in node.attrs.items() if key not in {"open", "data-reader-depth", "class", "role"}}
        classes = [item for item in (node.attrs.get("class") or "").split() if item not in {"reader-depth", "paper-footer"}]
        attrs.update({"id": section_id, "class": " ".join(dict.fromkeys(classes + ["paper-subsection", "paper-native-subsection"])), "aria-labelledby": identifier})
        encoded = "".join(f' {key}="{html.escape(value or "", quote=True)}"' for key, value in attrs.items())
        opening = source.find(">", node.start) + 1
        closing = source.rfind("</" + node.tag, opening, node.end)
        patches.extend([(node.start, opening, "<section" + encoded + ">" + ("" if summary else heading(level, identifier, title))),
                        (closing, node.end, "</section>")])
        if summary:
            patches.append((summary.start, summary.end, aliases(summary, identifier) + heading(level, identifier, title)))
        if repeated:
            removed_headings.add(repeated.start)
            patches.append((repeated.start, repeated.end, aliases(repeated, identifier)))
    for node in document.nodes:
        if not node.inside(main) or node.tag not in {"h2", "h3", "h4"} or node.start in removed_headings:
            continue
        if node.attrs.get("id") == "fv-inspector-title" or "data-hr-title" in node.attrs:
            continue
        title = "".join(node.text).strip()
        identifier = node.attrs.get("id")
        if not identifier:
            base = node.parent.attrs["id"] if node.tag == "h2" and node.parent.parent is main else slug(title)
            identifier = unique(base + "-heading")
        nested = node.tag == "h3" and any(parent.tag == "details" for parent in node.ancestors())
        widget = any(parent.attrs.get("id") == "file-flow-viewer" or
                     set((parent.attrs.get("class") or "").split()) & {"paper-card-grid", "paper-metrics"}
                     for parent in node.ancestors())
        level = 4 if nested and not widget else int(node.tag[1])
        opening = source.find(">", node.start) + 1
        closing = source.rfind("</" + node.tag, opening, node.end)
        attrs = {**node.attrs, "id": identifier}
        encoded = "".join(f' {key}="{html.escape(value or "", quote=True)}"' for key, value in attrs.items())
        patches.append((node.start, node.end, f"<h{level}{encoded}>" + source[opening:closing] + link(identifier, title) + f"</h{level}>"))
    for start, end, value in sorted(patches, reverse=True):
        source = source[:start] + value + source[end:]
    return source


def sync_product_story(check=False):
    source = (BASE / "assets" / "paper.html").read_text(encoding="utf-8")
    source = source.replace('<html lang="en"', '<html lang="en" data-template-variant="product-story"', 1)
    source = source.replace('name="paper-template-name" content="Enriched left-nav paper"',
                            'name="paper-template-name" content="Product story paper"', 1)
    contract = json_script(source, "paper-template-contract")
    contract.update({"name": "Product story paper", "variant": "product-story"})
    node = Document(source).by_id("paper-template-contract")
    opening = source.find(">", node.start) + 1
    closing = source.rfind("</script", opening, node.end)
    source = source[:opening] + json.dumps(contract, ensure_ascii=False).replace("<", r"\u003c") + source[closing:]
    file = BASE / "assets" / "product-story.html"
    if check:
        if not file.exists() or file.read_text(encoding="utf-8") != source:
            raise ValueError("Product-story atlas is stale; run templates.")
    else:
        write_new(file, source, overwrite=True)


def family_shell(source, layout, contract):
    document = Document(source)
    title = document.by_id("paper-title")
    header = title.parent
    title, dek, metadata = (source[node.start:node.end] for node in document.nodes if node.parent is header)
    if layout == "editorial-journal":
        opening = f'<div class="journal-lead">{title}{dek}</div>{metadata}'
    elif layout == "evidence-atlas":
        opening = f'{title}<div class="atlas-context">{dek}{metadata}</div>'
    elif layout == "decision-brief":
        opening = f'<div class="brief-question">{title}{dek}</div><div class="brief-record">{metadata}</div>'
    else:
        opening = f'<div class="field-label">{title}</div><div class="field-context">{dek}{metadata}</div>'
    source = source[:header.start] + f'<header class="paper-head paper-family-head">{opening}</header>' + source[header.end:]
    source = source.replace('<html lang="en"', f'<html lang="en" data-template-variant="{layout}"', 1)
    name = FAMILY_NAMES[layout] + " paper"
    source = source.replace('name="paper-template-name" content="Enriched left-nav paper"',
                            f'name="paper-template-name" content="{name}"', 1)
    contract.update({"name": name, "variant": layout})
    node = Document(source).by_id("paper-template-contract")
    opening = source.find(">", node.start) + 1
    closing = source.rfind("</script", opening, node.end)
    source = source[:opening] + json.dumps(contract, ensure_ascii=False).replace("<", r"\u003c") + source[closing:]
    css = (BASE / "assets" / f"{layout}.css").read_text(encoding="utf-8")
    return source.replace("</head>", f'<style id="paper-family-style">\n{css}</style></head>', 1)


def sync_layout_examples(check=False):
    fields = json.loads((BASE / "assets" / "layout-example.json").read_text(encoding="utf-8"))
    bridge = """<script id="paper-chooser-preview">
// Sandboxed local-file previews have opaque origins. Accept only the parent
// window, and only palette IDs shipped with this sample.
if (parent !== window) {
 const allowed = new Set(JSON.parse(document.getElementById('paper-template-contract').textContent).themes.map(theme => theme.id));
 addEventListener('message', ({source, data}) => {
  if (source === parent && data?.type === 'workloom-paper-preview-theme' && allowed.has(data.palette)) {
   document.documentElement.dataset.palette = data.palette;
  }
 });
}
</script>"""
    for layout, (_, filename, _, _, _) in LAYOUT_EXAMPLES.items():
        file = BASE / "assets" / filename
        expected = scaffold(FAMILY_EXAMPLE_TYPE, fields, layout=layout)
        expected = expected.replace("</body>", bridge + "</body>", 1)
        sync_template(file, expected, check, "layout example")


def sync_template(file, expected, check, kind="template"):
    if check:
        if not file.exists() or file.read_text(encoding="utf-8") != expected:
            raise ValueError(f"Stale {kind}: {file.name}; run templates.")
    else:
        write_new(file, expected, overwrite=True)


def sync_chooser(check=False):
    types = catalog()["types"]
    themes = theme_catalog()["presets"]
    file = BASE / "assets" / "layout-comparison.html"
    source = file.read_text(encoding="utf-8")
    expected = source

    def select(identifier, choices):
        nonlocal expected
        node = Document(expected).by_id(identifier)
        end = expected.index(">", node.start) + 1
        expected = replace_node(expected, identifier, expected[node.start:end] + "\n" +
                                "\n".join(f"          {choice}" for choice in choices) + "\n        </select>")

    select("chooser-type", (option(item["id"], item["name"], outcome=item["outcome"]) for item in types))
    select("chooser-layout", (option(key, value[0]) for key, value in LAYOUT_EXAMPLES.items()))
    select("chooser-theme", (option(item["id"], theme_name(item), character=item["character"]) for item in themes))
    cards = []
    for layout, (name, filename, description, fragment, link) in LAYOUT_EXAMPLES.items():
        cards.append(f'''    <article class="sample" id="layout-{layout}" aria-labelledby="name-{layout}">
      <header class="sample-heading">
        <h3 id="name-{layout}"><a href="{filename}">{name}</a></h3>
        <code>{layout}</code>
        <p>{description} <a href="{filename}#{fragment}">{link}</a>.</p>
      </header>
      <iframe src="{filename}" title="{name} paper preview" sandbox="allow-scripts" loading="lazy"></iframe>
    </article>''')
    expected = replace_node(expected, "chooser-samples", '<div class="samples" id="chooser-samples">\n' +
                            "\n".join(cards) + "\n  </div>")
    sync_template(file, expected, check)


def sync_themes(check=False):
    definitions = theme_catalog()
    presets, defaults = definitions["presets"], definitions["defaults"]
    identifiers = tuple(item["id"] for item in presets)
    if (identifiers[:len(LEGACY_PALETTES)] != LEGACY_PALETTES or len(set(identifiers)) != len(identifiers)
            or any(not re.fullmatch(r"[a-z][a-z0-9-]*", value) for value in identifiers)):
        raise ValueError("Theme IDs must be unique and retain the original author choices in order.")
    properties = {
        "bodyFont": "body-font", "headingFont": "heading-font", "lineHeight": "leading",
        "copyWidth": "copy-width", "layoutWidth": "layout-width", "navWidth": "nav-width",
        "gap": "gap", "sectionSpace": "section-space", "titleAlign": "title-align",
        "copyMargin": "copy-margin", "radius": "radius", "cellPadding": "cell-padding",
        "titleWeight": "title-weight", "headingTracking": "heading-tracking",
    }
    rows, rails = [], []
    for preset in presets:
        values = {**defaults, **preset}
        declarations = []
        for key, variable in properties.items():
            value = values[key]
            if not isinstance(value, str) or re.search(r"[<>{};]", value) or remote_css(value):
                raise ValueError(f"Unsafe theme declaration: {preset['id']}.{key}")
            declarations.append(f"--paper-{variable}:{value}")
        rows.append(f'html[data-palette="{preset["id"]}"]' + "{" + ";".join(declarations) + "}")
        if values["header"] == "rail":
            rails.append(f'html[data-palette="{preset["id"]}"] .paper-head')
    css = "\n".join(rows) + """
body{font-family:var(--paper-body-font)}
h1,h2,h3,h4{font-family:var(--paper-heading-font)}
.topbar,.sidebar,button,input,select,.metadata,.reader-section-controls{font-family:var(--cp-sans)}
@media screen {
 body{line-height:var(--paper-leading)}
 h1{font-weight:var(--paper-title-weight);letter-spacing:var(--paper-heading-tracking)}
 .paper-head{max-width:var(--paper-copy-width);text-align:var(--paper-title-align)}
 .paper-head .metadata{justify-content:var(--paper-title-align)}
 #paper>section{padding-top:var(--paper-section-space)}
 #paper>section>h2,#paper>section>h3,#paper section p,#paper section ul,#paper section ol,#paper section dl,
 .paper-subsection,.paper-terminology,.file-examples,.paper-footer,.proposal,.decision,.code-panel{
  max-width:var(--paper-copy-width);margin-left:var(--paper-copy-margin);margin-right:var(--paper-copy-margin)
 }
 .proposal,.decision,.table-scroll,.code-panel,figure.architecture{border-radius:var(--paper-radius)}
 th,td{padding:var(--paper-cell-padding) 16px}
}
@media screen and (min-width:1101px) {
 .document-layout{max-width:var(--paper-layout-width);grid-template-columns:var(--paper-nav-width) minmax(0,1fr);gap:var(--paper-gap)}
}
@media screen and (min-width:901px) {
 RAILS{display:grid;grid-template-columns:minmax(0,1fr) minmax(140px,180px);column-gap:24px;text-align:left}
 RAILS_HEADINGS{grid-column:1}
 RAILS_METADATA{grid-column:2;grid-row:1 / span 2;display:grid;align-self:start;justify-content:start;gap:8px;margin-top:0}
}
@media screen and (max-width:900px) {
 .paper-head{display:block;text-align:left}
 .paper-head .metadata{display:flex;justify-content:flex-start}
 .paper-subsection,.paper-terminology{max-width:100%}
 #paper>section{padding-top:clamp(32px,var(--paper-section-space),46px)}
 th,td{padding:12px}
}
"""
    css = css.replace("RAILS_HEADINGS", ",".join(selector + " > h1," + selector + " > .dek" for selector in rails))
    css = css.replace("RAILS_METADATA", ",".join(selector + " > .metadata" for selector in rails))
    css = css.replace("RAILS", ",".join(rails))
    file = BASE / "assets" / "paper.html"
    source = file.read_text(encoding="utf-8")
    original = source
    source = source.replace("Twelve visual themes, each with light/dark appearance.",
                            "Author-selected visual themes, each with light/dark appearance.")
    source = source.replace("{{TERMINOLOGY_HTML}}", TERM_TABLE_DRAFT)
    if '<meta name="paper-title"' not in source:
        source = source.replace("<title>{{TITLE}}</title>", '<title>{{TITLE}}</title>'
                                '<meta name="paper-title" content="{{TITLE}}">'
                                '<meta property="og:title" content="{{TITLE}}">', 1)
    style = f'<style id="paper-theme-presentation">\n{css}\n</style>'
    node = Document(source).by_id("paper-theme-presentation")
    source = source[:node.start] + style + source[node.end:] if node else source.replace("</head>", style + "</head>", 1)
    reading = '<style id="paper-reading-style">\n' + (BASE / "assets" / "reading.css").read_text(encoding="utf-8") + "\n</style>"
    node = Document(source).by_id("paper-reading-style")
    source = source[:node.start] + reading + source[node.end:] if node else source.replace("</head>", reading + "</head>", 1)
    story = '<style id="paper-product-story-style">\n' + (BASE / "assets" / "product-story.css").read_text(encoding="utf-8") + "\n</style>"
    node = Document(source).by_id("paper-product-story-style")
    source = source[:node.start] + story + source[node.end:] if node else source.replace("</head>", story + "</head>", 1)
    paint = []
    color_keys = {"bg", "surface", "surface-soft", "border", "text", "text-muted", "text-soft", "link"}
    for preset in presets[len(LEGACY_PALETTES):]:
        selector = f'html[data-palette="{preset["id"]}"]'
        accent = preset["accent"]
        for appearance in ("light", "dark"):
            colors = preset[appearance]
            if colors.keys() != color_keys or any(not re.fullmatch(r"#[0-9a-fA-F]{6}", color)
                                                  for color in [*colors.values(), accent]):
                raise ValueError(f"Invalid palette colors: {preset['id']}/{appearance}")
            target = selector + ('[data-theme="dark"]' if appearance == "dark" else "")
            paint.append(target + "{" + ";".join(f"--cp-{key}:{value}" for key, value in colors.items()) + "}")
        paint.append(f"{selector} .topbar{{box-shadow:inset 0 3px {accent}}}")
    new_paint = '<style id="paper-theme-paint">\n@media screen {\n' + "\n".join(paint) + "\n}\n</style>"
    node = Document(source).by_id("paper-theme-paint")
    source = source[:node.start] + new_paint + source[node.end:] if node else source.replace("</head>", new_paint + "</head>", 1)
    contract = json_script(source, "paper-template-contract")
    contract["themeRule"] = definitions["rule"]
    contract["criticalRules"].update({"readerPersona": False, "nativeSubsections": True, "footer": False,
                                      "terminologyTableRequired": True})
    contract["themes"] = []
    for preset in presets:
        values = {**defaults, **preset}
        contract["themes"].append({
            "id": preset["id"], "name": theme_name(preset), "appearances": ["light", "dark"],
            "presentation": {"character": preset["character"], "bodyFont": values["bodyFont"],
                             "headingFont": values["headingFont"], "header": values["header"]},
        })
    options = "".join(option(preset["id"], theme_name(preset)) for preset in presets)
    for identifier in ("paper-palette", "paper-default-palette"):
        select = Document(source).by_id(identifier)
        opening = source.index(">", select.start) + 1
        source = source[:opening] + options + source[source.rfind("</select", opening, select.end):]
    grid = next(node for node in Document(source).nodes if node.attrs.get("class") == "palette-preview-grid")
    opening = source.index(">", grid.start) + 1
    legacy_buttons = re.findall(r'<button\b[^>]*>.*?</button>', source[opening:grid.end], re.S)[:len(LEGACY_PALETTES)]
    new_buttons = [f'<button type="button" data-palette-set="{preset["id"]}" aria-pressed="false">'
                   f'<span style="background:{preset["light"]["link"]}"></span>{html.escape(theme_name(preset))}</button>'
                   for preset in presets[len(LEGACY_PALETTES):]]
    source = source[:opening] + "".join(legacy_buttons + new_buttons) + source[source.rfind("</div", opening, grid.end):]
    source = re.sub(r"const allowed=\[[^\n]*?\];", "const allowed=" + json.dumps(identifiers, separators=(",", ":")) + ";",
                    source, count=1)
    node = Document(source).by_id("paper-template-contract")
    opening_end = source.find(">", node.start) + 1
    closing_start = source.rfind("</script", opening_end, node.end)
    source = source[:opening_end] + json.dumps(contract, ensure_ascii=False).replace("<", r"\u003c") + source[closing_start:]
    if check:
        if source != original:
            raise ValueError("Theme presentation CSS/contract is stale; run themes and regenerate templates.")
    else:
        write_new(file, source, overwrite=True)


def slot_guard(value):
    document = Document(value)
    for node in document.nodes:
        if node.tag in BLOCKED or node.tag in {"h1", "h2", "main", "html", "head", "body"}:
            raise ValueError(f"HTML slots cannot introduce <{node.tag}>; use escaped code and h3/h4 subsections.")
        for key, target in node.attrs.items():
            if key.startswith("on") or key == "srcdoc":
                raise ValueError(f"HTML slots cannot introduce active attribute {key}.")
            if key in CSS_ATTRIBUTES and remote_css(target or ""):
                raise ValueError("Styles and SVG presentation attributes cannot load external assets.")
            if node.tag == "use" and key in {"href", "xlink:href"} and not (target or "").startswith("#"):
                raise ValueError("SVG reuse must reference an in-document definition.")
            if key in {"href", "src", "xlink:href"} and not safe_link(target or ""):
                raise ValueError("HTML slots accept only in-document anchors and HTTPS source links.")


def safe_link(target):
    if target.startswith("#"):
        return True
    try:
        parts = urlsplit(target)
    except ValueError:
        return False
    return parts.scheme == "https" and bool(parts.netloc) and not parts.username and not parts.password


def remote_css(value):
    return bool(re.search(r"@import", value, re.I)) or any(
        not match.group(1).strip().strip("'\"").startswith("#")
        for match in re.finditer(r"url\(([^)]*)\)", value, re.I))


def scaffold(identifier, overrides=None, palette="azure", layout="enriched", title_override=None):
    selected = paper_type(identifier)
    if not selected:
        raise ValueError(f"Unknown paper type: {identifier}")
    if palette not in {preset["id"] for preset in theme_catalog()["presets"]}:
        raise ValueError(f"Unknown palette: {palette}")
    if layout not in LAYOUTS:
        raise ValueError(f"Unknown paper layout: {layout}")
    # New family assets are finished examples, not input to an author's draft.
    family = layout in FAMILY_NAMES
    source = (BASE / "assets" / LAYOUTS["enriched" if family else layout]).read_text(encoding="utf-8")
    contract = json_script(source, "paper-template-contract")
    kinds = {slot["key"]: slot["kind"] for slot in contract["slots"]}
    fields = {
        "TITLE": "",
        "DESCRIPTION": selected["outcome"],
        "BRAND": "Paper",
        "DEK": f"[Author: State the reader outcome. {selected['goal']}]",
        "STATUS": "Draft",
        "DATE": "Undated",
        "AUDIENCE": "[Author: Intended readers]",
        "SIDEBAR_NOTE": selected["goal"],
        "FOOTER_HTML": "",
        "HERO_TITLE_HTML": "",
        "TERMINOLOGY_HTML": TERM_TABLE_DRAFT,
    }
    topics = {item["id"]: item for kind in ("required", "recommended", "conditional") for item in selected[kind]}
    for index, group in enumerate(selected["mainSections"], 1):
        fields[f"SECTION_{index}_HEADING"] = group["title"]
        content = ["<p>[Author: Useful group overview, with material qualifications visible]</p>"]
        for key in group["required"]:
            if key == "terminology":
                continue
            topic = topics[key]
            content.append(f'<section class="paper-subsection paper-native-subsection" id="{key}"><h3>{html.escape(topic["title"])}</h3>'
                           f'<p>[Author: {html.escape(topic["purpose"])}]</p></section>')
        fields[f"SECTION_{index}_HTML"] = "".join(content)
    overrides = overrides or {}
    unknown = set(overrides) - set(kinds)
    if unknown:
        raise ValueError(f"Unknown template fields: {', '.join(sorted(unknown))}")
    fields.update(overrides)
    if any(not isinstance(value, str) for value in fields.values()):
        raise ValueError("Template fields must be strings.")
    for key, value in fields.items():
        if kinds[key] == "html":
            slot_guard(value)
    fields["TERMINOLOGY_HTML"] = normalize_terminology(fields["TERMINOLOGY_HTML"])
    hero = Document(fields["HERO_TITLE_HTML"])
    if any(node.tag not in {"span", "em", "strong", "code", "br", "small", "sup", "sub", "b", "i"}
           for node in hero.nodes):
        raise ValueError("HERO_TITLE_HTML accepts inline title formatting only.")
    rendered = visible_label(hero)
    cli_title = plain_label(title_override)
    authored_title = plain_label(fields["TITLE"])
    if fields["HERO_TITLE_HTML"].strip() and not rendered:
        raise ValueError("HERO_TITLE_HTML must contain a visible title.")
    if not cli_title and authored_title and rendered and authored_title != rendered:
        raise ValueError("TITLE and HERO_TITLE_HTML must express the same title.")
    title = cli_title or authored_title or rendered or f"{selected['name']} draft"
    fields["TITLE"] = title
    if rendered != title:
        fields["HERO_TITLE_HTML"] = html.escape(title, quote=True)
    # Keep legacy footer facts/links, but make them ordinary context in group five.
    if fields["FOOTER_HTML"]:
        fields["SECTION_5_HTML"] += "<footer>" + fields["FOOTER_HTML"] + "</footer>"
    if family:
        source = family_shell(source, layout, contract)
    document = Document(source)
    main = document.by_id("paper")
    if not main or main.tag != "main":
        raise ValueError("The source template must declare main#paper.")
    groups = []
    for index in range(1, 6):
        terms = ('<div class="paper-terminology" id="terminology"><h3 id="terminology-heading">'
                 'Terminology</h3>{{TERMINOLOGY_HTML}}</div>') if index == 1 else ""
        content = f'{{{{SECTION_{index}_HTML}}}}{terms}'
        if family:
            content = f'<div class="paper-family-copy">{content}</div>'
        groups.append(f'<section id="paper-section-{index}"><h2>{{{{SECTION_{index}_HEADING}}}}</h2>{content}</section>')
    sections = [node for node in document.nodes if node.tag == "section" and node.parent is main]
    if len(sections) != len(groups):
        raise ValueError("The source atlas must provide five section slots.")
    for section, content in reversed(list(zip(sections, groups))):
        source = source[:section.start] + content + source[section.end:]
    for runtime_id in ("template-palette-script", "paper-type-guide-script"):
        if Document(source).by_id(runtime_id):
            source = replace_node(source, runtime_id, "")
    source = re.sub(r"\{\{([A-Z][A-Z_0-9]*)\}\}",
                    lambda match: html.escape(fields[match[1]], quote=True)
                    if kinds[match[1]] == "text" else fields[match[1]], source)
    source = re.sub(r'(<meta\b[^>]*name="paper-default-palette"[^>]*content=")[^"]*',
                    lambda match: match[1] + palette, source)
    source = re.sub(r'(<html\b[^>]*>)', lambda match: re.sub(
        r'(data-(?:default-)?palette=")[^"]*', lambda attr: attr[1] + palette, match[1]), source, count=1)
    source = source.replace("</head>", f'<meta name="paper-type" content="{identifier}"></head>', 1)
    return native_sections(source)


def rubric(selected):
    common = [
        ("claims-and-sources", "Trace decisive claims to sources actually read; distinguish verified facts, reports, inference, proposals and unknowns."),
        ("reasoning-and-alternatives", "Explain causality and the strongest alternative path or explanation where relevant, including contrary evidence."),
        ("scope-and-commitments", "Keep non-goals, uncertainty and stop conditions visible; do not invent owners, dates, capacity, metrics, approval or delivery."),
        ("reader-depth-and-terms", "Define actual terms; make every subsection visible, meaningfully anchored and concise, with decisive caveats beside the claims they qualify."),
    ]
    return [{"id": key, "question": question} for key, question in common] + [
        {"id": f"type-outcome-{index}", "question": question}
        for index, question in enumerate(selected["outcomeChecks"][:3], 1)
    ]


def review(source, suffix=".html", receipt=None):
    document = Document(source)
    identifier = document.metadata("paper-type")
    selected = paper_type(identifier)
    digest = hashlib.sha256(source.encode("utf-8")).hexdigest()
    issues, warnings = [], []
    result = {"status": "hold", "sha256": digest, "type": identifier, "issues": issues, "warnings": warnings}
    if suffix.lower() != ".html":
        issues.append("Canonical paper delivery must be a .html file.")
    if not selected:
        issues.append("Declare one supported paper-type metadata value.")
        return result
    result["goal"], result["rubric"] = selected["goal"], rubric(selected)
    ids = [node.attrs["id"] or "" for node in document.nodes if "id" in node.attrs]
    duplicates = sorted({key for key in ids if not key or ids.count(key) > 1})
    if duplicates:
        issues.append(f"Empty or duplicate element IDs: {', '.join(duplicates)}")
    main = document.by_id("paper")
    if not main or main.tag != "main":
        issues.append("Declare main#paper.")
        return result
    heading = document.by_id("paper-title")
    title = next((node for node in document.nodes if node.tag == "title" and node.parent and node.parent.tag == "head"), None)
    name = visible_label(document, heading) if heading and heading.tag == "h1" and heading.inside(main) else ""
    if not name or not title or any(name != plain_label(value) for value in (
            "".join(title.text), document.metadata("paper-title"), document.metadata("og:title", "property"))):
        issues.append("Use the same visible paper heading, HTML title and title metadata, independent of the filename.")
    body = [node for node in document.nodes if node.inside(main)]
    groups = [node for node in body if node.tag == "section" and node.parent is main]
    headings = [node for node in body if node.tag == "h2"]
    if not 1 <= len(groups) <= 5 or len(headings) != len(groups) or any(node.parent not in groups for node in headings):
        issues.append("Use one to five main sections, each with one direct h2; use h3/h4 for all subsections.")
    if any(not document.prose(node, overview=True) for node in groups):
        issues.append("Every main section needs a useful overview.")
    if document.by_id("component-library") or any("data-template-library" in node.attrs for node in body):
        issues.append("Remove the optional authoring component library from the finished paper.")
    terms = document.by_id("terminology")
    term_children = children(document, terms) if terms else []
    if (not terms or not terms.inside(main) or len(term_children) != 2 or term_children[0].tag not in {"h3", "h4"}
            or term_children[1].tag != "table" or direct_text(document, terms)):
        issues.append("Use a native heading followed by a semantic Term/Definition table in #terminology.")
    else:
        issue = term_table_issue(document, term_children[1])
        if issue:
            issues.append(issue)
    if document.by_id("paper-reader-persona") or document.by_id("paper-palette") or document.by_id("paper-use-default"):
        issues.append("Remove reader persona/theme selectors and their reset controls; theme choice belongs to the author.")
    if any(node.tag in {"details", "summary"} or "data-reader-depth" in node.attrs for node in body):
        issues.append("Replace collapsible content with native h3/h4 subsections and stable anchors.")
    if any(node.tag == "footer" for node in document.nodes):
        issues.append("Remove the footer; retain genuine sources and context in the final main group.")
    for node in body:
        if node.tag in {"h2", "h3", "h4"} and "data-hr-title" not in node.attrs and (not node.attrs.get("id") or not "".join(node.text).strip()):
            issues.append("Give every subsection heading a nonempty title and a stable source-level ID.")
    for identifier in ("paper-shell-script", "paper-srcdoc-anchor-script", "responsive-diagrams-script"):
        if not document.by_id(identifier):
            issues.append(f"Retain the shared reader runtime: {identifier}")
    visible_text, all_prose = [], []
    for text, stack in document.data:
        if main in stack:
            all_prose.append(text)
            if not any(node.tag in NON_PROSE or node.attrs.get("data-paper-reference") == "true" for node in stack):
                visible_text.append(text)
    words = len(re.findall(r"\b[\w]+(?:['’-][\w]+)*\b", " ".join(visible_text)))
    result["coreWords"] = words
    if words > catalog()["bodyWordCeiling"]:
        issues.append(f"Core narrative is {words} words; keep it within {catalog()['bodyWordCeiling']} without hiding the argument.")
    authored = " ".join(all_prose) + " ".join(
        value or "" for node in document.nodes if node.tag not in {"script", "style"} for value in node.attrs.values())
    if PLACEHOLDER.search(authored):
        issues.append("Replace all template slots and [Author: ...] drafting guidance.")
    coverage = {}
    for node in body:
        keys = [node.attrs.get("id", "")] + (node.attrs.get("data-paper-covers") or "").split()
        for key in keys:
            if key:
                coverage[key] = node
        if node.attrs.get("data-paper-critical") == "true" and any(parent.tag == "details" for parent in node.ancestors()):
            issues.append("Move data-paper-critical qualifications out of collapsible detail.")
        depth = node.attrs.get("data-reader-depth")
        if depth and (node.tag != "details" or depth not in {"1", "2"}):
            issues.append("Remove obsolete reader-depth attributes from finished papers.")
    for topic in selected["required"]:
        node = coverage.get(topic["id"])
        if not node or not document.prose(node):
            issues.append(f"Missing required {selected['name']} coverage: {topic['id']}")
    for topic in selected["recommended"]:
        if topic["id"] not in coverage:
            warnings.append(f"Optional recommended coverage: {topic['id']} — {topic['purpose']}")
    for node in document.nodes:
        if node.tag in {"base", "iframe", "object", "embed", "img", "image", "foreignobject"}:
            issues.append(f"Keep the artifact offline and SVG-only; remove <{node.tag}>.")
        if node.tag == "meta" and (node.attrs.get("http-equiv") or "").lower() == "refresh":
            issues.append("A paper must not redirect its reader.")
        if any(key.startswith("on") or key == "srcdoc" for key in node.attrs):
            issues.append("Do not embed inline executable source attributes.")
        for key in ("href", "src", "xlink:href", "action", "formaction", "poster"):
            if key not in node.attrs:
                continue
            target = node.attrs[key] or ""
            if key in {"src", "action", "formaction", "poster"} or (node.tag == "link" and key == "href"):
                issues.append("External assets, embeds and form actions are not part of a self-contained paper.")
            elif node.tag == "use" and not target.startswith("#"):
                issues.append("SVG reuse must reference an in-document definition.")
            elif not safe_link(target):
                issues.append(f"Use verified HTTPS source links or in-document anchors, not {target!r}.")
            elif target.startswith("#") and unquote(target[1:]) not in ids:
                issues.append(f"Broken in-document anchor: {target}")
        if (node.tag == "style" and remote_css("".join(node.text))) or any(
                remote_css(value or "") for key, value in node.attrs.items() if key in CSS_ATTRIBUTES):
            issues.append("Styles cannot import or load external assets.")
        if node.tag == "script" and node.attrs.get("type") != "application/json":
            if re.search(r"\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon\s*\(|\bimport\s*\(|^\s*import\s", "".join(node.text), re.M):
                issues.append("Reader JavaScript must not fetch remote data, import modules or send telemetry.")
    if issues:
        return result
    result["status"] = "needs-author-review"
    if receipt is None:
        return result
    if not isinstance(receipt, dict):
        issues.append("Author review must be a JSON object.")
        result["status"] = "hold"
        return result
    if receipt.get("sha256") != digest or receipt.get("type") != selected["id"]:
        issues.append("The author review is stale or belongs to another paper/type.")
    checks = receipt.get("checks", {})
    if not isinstance(checks, dict):
        checks = {}
    for check in result["rubric"]:
        answer = checks.get(check["id"], {})
        if not isinstance(answer, dict):
            answer = {}
        anchors = answer.get("anchors", [])
        if not isinstance(anchors, list):
            anchors = []
        rationale = answer.get("rationale")
        if (answer.get("status") != "pass" or not isinstance(rationale, str) or not rationale.strip()
                or not anchors or any(not isinstance(anchor, str) or not anchor.startswith("#") or anchor[1:] not in ids for anchor in anchors)):
            issues.append(f"Complete the substantive author review with rationale and valid paper anchors: {check['id']}")
    conditional = receipt.get("conditionalCoverage", {})
    if not isinstance(conditional, dict):
        conditional = {}
    for topic in selected["conditional"]:
        answer = conditional.get(topic["id"], {})
        if not isinstance(answer, dict):
            answer = {}
        reason = answer.get("reason")
        if not isinstance(answer.get("applies"), bool) or not isinstance(reason, str) or not reason.strip():
            issues.append(f"Assess conditional coverage explicitly: {topic['id']} — {topic['when']}")
        elif answer["applies"] and topic["id"] not in coverage:
            issues.append(f"Required because its condition applies: {topic['id']}")
    browser = receipt.get("browser", {})
    if not isinstance(browser, dict):
        browser = {}
    for key in ("offline", "desktop", "mobile", "keyboard", "readerControls"):
        if browser.get(key) is not True:
            issues.append(f"Record actual browser verification, not an assumed pass: {key}")
    result["status"] = "hold" if issues else "ready"
    return result


def write_new(path, content, overwrite=False):
    path = Path(path)
    if path.exists() and not overwrite:
        raise ValueError(f"Refusing to overwrite {path}; use --overwrite for this exact file.")
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="\n") as output:
        output.write(content)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    init = sub.add_parser("init", help="Create an editable HTML draft, not an approved paper.")
    init.add_argument("output")
    init.add_argument("--type", required=True, choices=[item["id"] for item in catalog()["types"]])
    init.add_argument("--content", help="Optional JSON mapping of the template's text/HTML slots.")
    init.add_argument("--title")
    init.add_argument("--palette", choices=[preset["id"] for preset in theme_catalog()["presets"]], default="azure")
    init.add_argument("--template", choices=LAYOUTS, default="enriched",
                      help="Choose a layout independently of paper type and palette (default: enriched).")
    init.add_argument("--overwrite", action="store_true")
    check = sub.add_parser("review", help="Check structure and require a substantive, exact-file author review.")
    check.add_argument("paper")
    check.add_argument("--author-review")
    check.add_argument("--checklist", help="Write an unapproved review checklist for the actual file hash.")
    check.add_argument("--overwrite-checklist", action="store_true", help="Replace only the explicitly named review checklist.")
    check.add_argument("--structure-only", action="store_true", help="Do not treat successful structure checks as a ready paper.")
    templates = sub.add_parser("templates", help="Regenerate type starters, layout examples and the offline chooser.")
    templates.add_argument("--check", action="store_true")
    themes = sub.add_parser("themes", help="Regenerate theme CSS, metadata and author palette choices.")
    themes.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        if args.command == "init":
            if Path(args.output).suffix.lower() != ".html":
                raise ValueError("The canonical output must be .html.")
            fields = json.loads(Path(args.content).read_text(encoding="utf-8")) if args.content else {}
            if not isinstance(fields, dict):
                raise ValueError("Content must be a JSON object of template fields.")
            write_new(args.output, scaffold(args.type, fields, args.palette, args.template, args.title), args.overwrite)
            print(json.dumps({"status": "draft", "output": args.output, "type": args.type, "template": args.template}))
        elif args.command == "themes":
            sync_themes(args.check)
            print(json.dumps({"status": "current", "themes": len(theme_catalog()["presets"])}))
        elif args.command == "templates":
            sync_product_story(args.check)
            sync_layout_examples(args.check)
            sync_chooser(args.check)
            for selected in catalog()["types"]:
                target = BASE / "templates" / f"{selected['id']}.html"
                expected = scaffold(selected["id"])
                sync_template(target, expected, args.check, "type starter")
            print(json.dumps({"status": "current", "types": len(catalog()["types"])}))
        else:
            file = Path(args.paper)
            source = file.read_bytes().decode("utf-8")
            receipt = json.loads(Path(args.author_review).read_text(encoding="utf-8")) if args.author_review else None
            result = review(source, file.suffix, receipt)
            if args.checklist:
                if Path(args.checklist).resolve() == file.resolve():
                    raise ValueError("A review checklist cannot replace the paper itself.")
                selected = paper_type(result["type"])
                if not selected:
                    raise ValueError("Fix paper-type metadata before creating a checklist.")
                checklist = {
                    "sha256": result["sha256"], "type": result["type"],
                    "checks": {item["id"]: {"status": "needs-review", "question": item["question"], "rationale": "", "anchors": []}
                               for item in rubric(selected)},
                    "conditionalCoverage": {item["id"]: {"applies": None, "condition": item["when"], "reason": ""}
                                            for item in selected["conditional"]},
                    "browser": {key: None for key in ("offline", "desktop", "mobile", "keyboard", "readerControls")},
                }
                write_new(args.checklist, json.dumps(checklist, indent=2) + "\n", args.overwrite_checklist)
            print(json.dumps(result, indent=2))
            return 0 if result["status"] == "ready" or (args.structure_only and not result["issues"]) else 1
    except (ValueError, OSError, json.JSONDecodeError) as error:
        print(json.dumps({"status": "hold", "error": str(error)}))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
