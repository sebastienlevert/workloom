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
PALETTES = ("azure", "forest", "plum", "ember", "slate", "rose", "ocean", "indigo", "olive", "terracotta", "graphite", "sand")
FAMILY_NAMES = {
    "editorial-journal": "Editorial journal",
    "evidence-atlas": "Evidence atlas",
    "decision-brief": "Decision brief",
    "field-notes": "Field notes",
}
LAYOUTS = {"enriched": "paper.html", "product-story": "product-story.html",
           **{layout: f"{layout}.html" for layout in FAMILY_NAMES}}
LAYOUT_NAMES = {"enriched": "Enriched left-nav paper", "product-story": "Product story paper",
                **{layout: name + " paper" for layout, name in FAMILY_NAMES.items()}}
FAMILY_EXAMPLE_TYPE = "research-and-investigation"


@dataclass
class Node:
    tag: str
    attrs: dict
    start: int
    parent: object = None
    end: int = 0
    open_end: int = 0
    close_start: int = 0
    duplicate_attrs: bool = False
    self_closing: bool = False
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
        self.nodes, self.stack, self.data, self.unmatched_closings = [], [], [], []
        self.feed(source)
        self.close()

    def position(self):
        line, column = self.getpos()
        return self.lines[line - 1] + column

    def handle_starttag(self, tag, attrs):
        start = self.position()
        node = Node(tag, dict(attrs), start, self.stack[-1] if self.stack else None)
        node.end = node.open_end = start + len(self.get_starttag_text())
        node.duplicate_attrs = len(node.attrs) != len(attrs)
        self.nodes.append(node)
        if tag not in VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        self.nodes[-1].self_closing = True
        if tag not in VOID:
            self.stack.pop()

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index].tag == tag:
                self.stack[index].close_start = self.position()
                self.stack[index].end = self.source.find(">", self.position()) + 1
                del self.stack[index:]
                break
        else:
            self.unmatched_closings.append(self.position())

    def handle_data(self, text):
        self.data.append((text, tuple(self.stack)))
        for node in self.stack:
            node.text.append(text)

    def by_id(self, identifier):
        return next((node for node in self.nodes if node.attrs.get("id") == identifier), None)

    def metadata(self, name):
        return next((node.attrs.get("content", "") for node in self.nodes
                     if node.tag == "meta" and node.attrs.get("name") == name), "")

    def prose(self, node, overview=False):
        return " ".join(text for text, stack in self.data if node in stack and not any(
            item.tag in {"script", "style", "h1", "h2", "h3", "h4"} or
            (overview and item.tag in {"details", "pre", "code"}) for item in stack)).strip()


def catalog():
    return json.loads((BASE / "references" / "paper-types.json").read_bytes().decode("utf-8"))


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
    def can_normalize(node):
        return not any(parent.tag == "table" and any(
            owner.attrs.get("id") == "terminology" for owner in parent.ancestors()) for parent in node.ancestors())

    document = Document(source)
    for node in sorted((node for node in document.nodes
                        if "heading-anchor" in (node.attrs.get("class") or "").split() and can_normalize(node)),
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
    for node in [node for node in document.nodes
                 if node.inside(main) and node.tag in {"details", "footer"} and can_normalize(node)]:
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
        if (not node.inside(main) or node.tag not in {"h2", "h3", "h4"}
                or node.start in removed_headings or not can_normalize(node)):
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


def layout_header(title, dek, metadata):
    return f'<header class="paper-head">{title}{dek}{metadata}</header>'


def layout_style(layout):
    if layout not in FAMILY_NAMES:
        return ""
    css = (BASE / "assets" / f"{layout}.css").read_text(encoding="utf-8")
    return f'<style id="paper-family-style">\n{css}\n</style>'


def layout_contract(contract, layout):
    contract = {**contract, "name": LAYOUT_NAMES[layout]}
    if layout == "enriched":
        contract.pop("variant", None)
    else:
        contract["variant"] = layout
    return json.dumps(contract, ensure_ascii=False).replace("<", r"\u003c")


def family_shell(source, layout, contract):
    document = Document(source)
    source = source.replace('<html lang="en"', f'<html lang="en" data-template-variant="{layout}"', 1)
    source = source.replace(f'name="paper-template-name" content="{LAYOUT_NAMES["enriched"]}"',
                            f'name="paper-template-name" content="{LAYOUT_NAMES[layout]}"', 1)
    node = Document(source).by_id("paper-template-contract")
    opening = source.find(">", node.start) + 1
    closing = source.rfind("</script", opening, node.end)
    source = source[:opening] + layout_contract(contract, layout) + source[closing:]
    return source.replace("</head>", layout_style(layout) + "</head>", 1)


def glossary_style():
    css = (BASE / "assets" / "glossary.css").read_text(encoding="utf-8")
    return f'<style id="paper-glossary-style">\n{css}\n</style>'


def restyle(source, layout):
    """Patch known presentation boundaries without reserializing a saved paper."""
    document = Document(source)
    problem = "Unrecognized paper layout markup; leave the original unchanged and restyle manually."

    def one(nodes):
        found = list(nodes)
        if len(found) != 1:
            raise ValueError(problem)
        return found[0]

    def part(node):
        return source[node.start:node.end]

    def closing(node):
        start = source.rfind(f"</{node.tag}", node.start, node.end)
        if start < node.start:
            raise ValueError(problem)
        return start

    def has_class(node, name):
        return name in (node.attrs.get("class") or "").split()

    root = one(node for node in document.nodes if node.tag == "html")
    head = one(node for node in document.nodes if node.tag == "head" and node.parent is root)
    current = root.attrs.get("data-template-variant", "enriched")
    main = one(node for node in document.nodes if node.attrs.get("id") == "paper")
    if (layout not in LAYOUTS or current not in LAYOUTS or main.tag != "main"
            or not paper_type(document.metadata("paper-type"))
            or document.by_id("template-palette-script")):
        raise ValueError(problem)
    title = one(node for node in document.nodes if node.attrs.get("id") == "paper-title" and node.tag == "h1")
    header = one(node for node in title.ancestors() if node.tag == "header" and node.parent is main)
    dek = one(node for node in document.nodes if node.inside(header) and node.tag == "p" and has_class(node, "dek"))
    metadata = one(node for node in document.nodes if node.inside(header) and node.tag == "div" and has_class(node, "metadata"))
    fragments = (part(title), part(dek), part(metadata))
    if part(header) != layout_header(*fragments):
        raise ValueError(problem)

    name = one(node for node in document.nodes if node.parent is head and node.tag == "meta"
               and node.attrs.get("name") == "paper-template-name")
    contract = one(node for node in document.nodes if node.attrs.get("id") == "paper-template-contract"
                   and node.tag == "script" and node.attrs.get("type") == "application/json" and not node.inside(main))
    data = json.loads("".join(contract.text))
    if (not isinstance(data, dict) or data.get("name") != LAYOUT_NAMES[current]
            or data.get("variant", "enriched") != current or name.attrs.get("content") != LAYOUT_NAMES[current]):
        raise ValueError(problem)

    root_open = re.match(r'''<html\b(?:[^>"']|"[^"]*"|'[^']*')*>''', source[root.start:], re.I)
    if not root_open:
        raise ValueError(problem)
    root_tag = root_open[0]
    attrs = [match for match in re.finditer(r'''[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)''', root_tag)
             if match[0] == f'data-template-variant="{current}"']
    if len(attrs) != int("data-template-variant" in root.attrs):
        raise ValueError(problem)
    variant = "" if layout == "enriched" else f' data-template-variant="{layout}"'
    start, end = (attrs[0].start() - 1, attrs[0].end()) if attrs else (len(root_tag) - 1, len(root_tag) - 1)
    if part(name) != f'<meta name="paper-template-name" content="{LAYOUT_NAMES[current]}">':
        raise ValueError(problem)
    name_tag = f'<meta name="paper-template-name" content="{LAYOUT_NAMES[layout]}">'
    patches = [
        (name.start, name.end, name_tag),
        (root.start + start, root.start + end, variant),
        (source.find(">", contract.start) + 1, closing(contract), layout_contract(data, layout)),
    ]
    styles = [node for node in document.nodes if node.attrs.get("id") == "paper-family-style"]
    if len(styles) > 1:
        raise ValueError(problem)
    if styles:
        style = styles[0]
        if style.parent is not head or part(style).replace("\r\n", "\n") != layout_style(current):
            raise ValueError(problem)
        patches.append((style.start, style.end, layout_style(layout)))
    elif layout_style(current):
        raise ValueError(problem)
    elif layout_style(layout):
        offset = closing(head)
        patches.append((offset, offset, layout_style(layout)))

    sections = [node for node in document.nodes if node.parent is main and node.tag == "section"]
    if [node.attrs.get("id") for node in sections] != [f"paper-section-{index}" for index in range(1, 6)]:
        raise ValueError(problem)
    for section in sections:
        heading = one(node for node in document.nodes if node.parent is section and node.tag == "h2")
        closing(heading)
        if any(node.attrs.get("class") == "paper-family-copy" for node in document.nodes if node.parent is section):
            raise ValueError(problem)
    glossary_patches = glossary_section(document, main, normalize_legacy=True)
    if layout == current and not glossary_patches:
        return source
    if layout == current:
        patches = []
    patches.extend(glossary_patches)
    if not document.by_id("paper-glossary-style"):
        offset = closing(head)
        patches.append((offset, offset, glossary_style()))
    for start, end, value in sorted(patches, reverse=True):
        source = source[:start] + value + source[end:]
    return source


def sync_family_examples(check=False):
    fields = json.loads((BASE / "assets" / "layout-example.json").read_text(encoding="utf-8"))
    for layout in FAMILY_NAMES:
        file = BASE / "assets" / LAYOUTS[layout]
        expected = scaffold(FAMILY_EXAMPLE_TYPE, fields, layout=layout)
        if check:
            if not file.exists() or file.read_text(encoding="utf-8") != expected:
                raise ValueError(f"Stale layout example: {file.name}; run templates.")
        else:
            write_new(file, expected, overwrite=True)


def sync_themes(check=False):
    definitions = json.loads((BASE / "references" / "theme-presets.json").read_bytes().decode("utf-8"))
    presets, defaults = definitions["presets"], definitions["defaults"]
    if tuple(item["id"] for item in presets) != PALETTES:
        raise ValueError("Theme presets must cover the twelve supported author choices in order.")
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
    source = source.replace(
        "Twelve palettes, each with light/dark appearance. Only paint tokens change; document order, geometry and controls remain the same.",
        "Twelve visual themes, each with light/dark appearance. Colors, system fonts, spacing and CSS placement vary; HTML structure, content order and controls stay the same.")
    style = f'<style id="paper-theme-presentation">\n{css}\n</style>'
    node = Document(source).by_id("paper-theme-presentation")
    source = source[:node.start] + style + source[node.end:] if node else source.replace("</head>", style + "</head>", 1)
    reading = '<style id="paper-reading-style">\n' + (BASE / "assets" / "reading.css").read_text(encoding="utf-8") + "\n</style>"
    node = Document(source).by_id("paper-reading-style")
    source = source[:node.start] + reading + source[node.end:] if node else source.replace("</head>", reading + "</head>", 1)
    story = '<style id="paper-product-story-style">\n' + (BASE / "assets" / "product-story.css").read_text(encoding="utf-8") + "\n</style>"
    node = Document(source).by_id("paper-product-story-style")
    source = source[:node.start] + story + source[node.end:] if node else source.replace("</head>", story + "</head>", 1)
    node = Document(source).by_id("paper-glossary-style")
    style = glossary_style()
    source = source[:node.start] + style + source[node.end:] if node else source.replace("</head>", style + "</head>", 1)
    contract = json_script(source, "paper-template-contract")
    contract["themeRule"] = definitions["rule"]
    contract["criticalRules"].update({"readerPersona": False, "nativeSubsections": True, "footer": False})
    for theme in contract["themes"]:
        preset = next(item for item in presets if item["id"] == theme["id"])
        values = {**defaults, **preset}
        theme["presentation"] = {"character": preset["character"], "bodyFont": values["bodyFont"],
                                 "headingFont": values["headingFont"], "header": values["header"]}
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


GLOSSARY_HEADER = '<thead><tr><th scope="col">Term</th><th scope="col">Definition</th></tr></thead>'
TABLE_TAGS = {"table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td", "colgroup", "col"}
TABLE_DISPLAY = {"table": "table", "caption": "table-caption", "thead": "table-header-group",
                 "tbody": "table-row-group", "tr": "table-row", "td": "table-cell", "th": "table-cell"}
TABLE_ROLES = {"table": "table", "thead": "rowgroup", "tbody": "rowgroup", "tr": "row",
               "th": "columnheader", "td": "cell"}
INACTIVE_GLOSSARY_TAGS = {"datalist", "defs", "details", "dialog", "noscript", "script", "style", "template", "title"}


def glossary_error(message):
    return ValueError(f"Glossary (#terminology): {message}")


def glossary_hidden(node):
    style = re.sub(r"/\*.*?\*/", "", node.attrs.get("style") or "", flags=re.S)
    return (node.tag in INACTIVE_GLOSSARY_TAGS
            or any(attr in node.attrs for attr in ("hidden", "inert"))
            or (node.attrs.get("aria-hidden") or "").strip().lower() == "true"
            or re.search(r"(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)"
                         r"|content-visibility\s*:\s*hidden|opacity\s*:\s*(?:0+(?:\.0*)?|\.0+)%?)"
                         r"\s*(?:!important\s*)?(?:;|$)", style, re.I))


def glossary_text(document, node, ignore_permalink=False):
    return "".join(text for text, stack in document.data if any(parent is node for parent in stack)
                   and not any(glossary_hidden(parent) or (ignore_permalink and parent.tag == "a"
                               and "heading-anchor" in (parent.attrs.get("class") or "").split())
                               for parent in stack)).strip()


def glossary_fragment(source, normalize_legacy=False):
    """Validate a Glossary fragment, returning the exact source unless migrating legacy pairs."""
    document = Document(source)

    def children(parent):
        return [node for node in document.nodes if node.parent is parent]

    def require_no_stray_text(parent):
        if any((stack[-1] if stack else None) is parent and text.strip() for text, stack in document.data):
            raise glossary_error("Move loose text into a Term or Definition cell.")

    def require_visible(node):
        if glossary_hidden(node):
            raise glossary_error("Keep the table, headers, rows and both cells visible; remove hiding attributes or styles.")

    def require_cell_content(node):
        require_visible(node)
        if not any(char.isprintable() and not char.isspace() for char in glossary_text(document, node)):
            raise glossary_error("Give each Term and Definition cell visible, nonempty text.")

    if document.unmatched_closings or any(
        node.duplicate_attrs or (node.tag not in VOID and not node.close_start
                                 and not (node.self_closing and (node.tag == "svg" or any(
                                     parent.tag == "svg" for parent in node.ancestors()))))
        for node in document.nodes
    ):
        raise glossary_error("Fix malformed markup: balance explicit tags and remove duplicate attributes.")
    if any(node.tag in {"plaintext", "xmp", "noembed", "noframes", "select", "textarea"} for node in document.nodes):
        raise glossary_error("Use ordinary text markup, not raw-text elements or form controls.")
    try:
        slot_guard(source)
    except ValueError as error:
        raise glossary_error(str(error)) from error
    require_no_stray_text(None)
    roots = children(None)
    if [node.tag for node in roots] != ["table"]:
        if not normalize_legacy or any(node.tag == "table" for node in roots):
            raise glossary_error("Use one native table with a Term and Definition header and body rows, without extra content.")
        if not roots:
            raise glossary_error("Supply one table or complete legacy term/definition pairs.")
        wrapper = roots[0] if [node.tag for node in roots] == ["dl"] else None
        if wrapper:
            require_visible(wrapper)
            require_no_stray_text(wrapper)
        pairs = children(wrapper) if wrapper else roots
        expected = ["dt", "dd"] if wrapper or (pairs and pairs[0].tag == "dt") else ["p", "blockquote"]
        if not pairs or len(pairs) % 2 or [node.tag for node in pairs] != expected * (len(pairs) // 2):
            raise glossary_error("Supply one table or ordered dt/dd or paragraph/blockquote term/definition pairs.")
        for node in pairs:
            require_cell_content(node)

        def opening(node, tag):
            return f"<{tag}" + source[node.start + len(node.tag) + 1:node.open_end]

        def retag(node, tag):
            # Keep attribute spelling, IDs, inner markup, and entity spellings as authored.
            return opening(node, tag) + source[node.open_end:node.close_start] + f"</{tag}>"

        body = [opening(wrapper, "tbody") if wrapper else "<tbody>"]
        cursor = wrapper.open_end if wrapper else 0
        for term, definition in zip(pairs[::2], pairs[1::2]):
            body.extend((source[cursor:term.start], "<tr>", retag(term, "td"),
                         source[term.end:definition.start], retag(definition, "td"), "</tr>"))
            cursor = definition.end
        end = wrapper.close_start if wrapper else len(source)
        migrated = f"<table>{GLOSSARY_HEADER}{''.join(body)}{source[cursor:end]}</tbody></table>"
        if wrapper:
            migrated = source[:wrapper.start] + migrated + source[wrapper.end:]
        return glossary_fragment(migrated)

    table = roots[0]
    parts = children(table)
    caption = parts[:1] if parts and parts[0].tag == "caption" else []
    groups = parts[len(caption):]
    if len(groups) < 2 or groups[0].tag != "thead" or any(group.tag != "tbody" for group in groups[1:]):
        raise glossary_error("Use one thead followed by one or more tbody groups (after an optional caption).")
    structure = [table, *caption, *groups]
    require_no_stray_text(table)
    for group in groups:
        require_no_stray_text(group)
        rows = children(group)
        if (not rows or any(row.tag != "tr" for row in rows) or (group.tag == "thead" and len(rows) != 1)):
            raise glossary_error("Use one header row in thead and at least one entry row per tbody.")
        structure.extend(rows)
        for row in rows:
            require_no_stray_text(row)
            cells = children(row)
            header = group.tag == "thead"
            allowed = ({"th"}, {"th"}) if header else ({"td", "th"}, {"td"})
            if len(cells) != 2 or any(cell.tag not in tags for cell, tags in zip(cells, allowed)):
                raise glossary_error("Use exactly two cells per row: Term and Definition.")
            if header and [glossary_text(document, cell) for cell in cells] != ["Term", "Definition"]:
                raise glossary_error("Keep both column headers visible and label them Term and Definition, in that order.")
            for cell in cells:
                scope = "col" if header else "row"
                if cell.tag == "th" and cell.attrs.get("scope", scope) != scope:
                    raise glossary_error(f'Set the header cell scope to "{scope}" or omit it.')
                if any((cell.attrs.get(attr, "1") or "").strip() != "1" for attr in ("rowspan", "colspan")):
                    raise glossary_error("Remove merged cells; each entry needs separate Term and Definition cells.")
                require_cell_content(cell)
            structure.extend(cells)
    if {node.start for node in document.nodes if node.tag in TABLE_TAGS} != {node.start for node in structure}:
        raise glossary_error("Remove nested tables and misplaced table elements.")
    for node in structure:
        require_visible(node)
        for display in re.findall(r"(?:^|;)\s*display\s*:\s*([-\w]+)",
                                  re.sub(r"/\*.*?\*/", "", node.attrs.get("style") or "", flags=re.S), re.I):
            if display.lower() != TABLE_DISPLAY[node.tag]:
                raise glossary_error("Do not override native table display on the table or its cells.")
        role = "rowheader" if node.tag == "th" and node.parent.parent.tag == "tbody" else TABLE_ROLES.get(node.tag)
        if "role" in node.attrs and node.attrs["role"] != role:
            raise glossary_error("Remove roles that override native table semantics.")
    return source


def glossary_section(document, main, normalize_legacy=False):
    sections = [node for node in document.nodes if node.attrs.get("id") == "terminology"]
    if len(sections) != 1 or sections[0] is main or not sections[0].inside(main):
        raise glossary_error("Keep one #terminology section inside the paper.")
    section = sections[0]
    if any(glossary_hidden(node) for node in [section, *section.ancestors()]):
        raise glossary_error("Keep the section and its ancestors visible.")
    if section.tag not in {"div", "section"} or not section.close_start or section.duplicate_attrs:
        raise glossary_error("Use a well-formed div or section for #terminology.")
    if any(node.tag not in {"article", "aside", "div", "section"} for node in section.ancestors() if node is not main and node.inside(main)):
        raise glossary_error("Place the section in ordinary paper content, not inside inline or table markup.")
    children = [node for node in document.nodes if node.parent is section]
    if not children or children[0].tag != "h3" or children[0].attrs.get("id") != "terminology-heading":
        raise glossary_error('Start with an h3 titled "Glossary" at #terminology-heading.')
    heading = children[0]
    if (not heading.close_start or heading.duplicate_attrs
            or re.sub(r"<!--.*?-->", "", document.source[section.open_end:heading.start], flags=re.S).strip()):
        raise glossary_error("Keep a well-formed heading and move loose text into the table.")
    title = glossary_text(document, heading, ignore_permalink=True)
    patches = []
    if title == "Terminology" and normalize_legacy:
        contents = document.source[heading.open_end:heading.close_start]
        renamed, changed = re.subn(r"^(\s*)Terminology(?=\s|<|$)", r"\1Glossary", contents)
        if changed != 1:
            raise glossary_error('Change the legacy heading to "Glossary" while retaining #terminology-heading.')
        renamed = renamed.replace('aria-label="Link to Terminology"', 'aria-label="Link to Glossary"')
        patches.append((heading.open_end, heading.close_start, renamed))
    elif title != "Glossary":
        raise glossary_error('Title the section "Glossary" and keep #terminology-heading.')
    fragment = document.source[heading.end:section.close_start]
    normalized = glossary_fragment(fragment, normalize_legacy)
    if normalized != fragment:
        patches.append((heading.end, section.close_start, normalized))
    return patches


def scaffold(identifier, overrides=None, palette="azure", layout="enriched"):
    selected = paper_type(identifier)
    if not selected:
        raise ValueError(f"Unknown paper type: {identifier}")
    if palette not in PALETTES:
        raise ValueError(f"Unknown palette: {palette}")
    if layout not in LAYOUTS:
        raise ValueError(f"Unknown paper layout: {layout}")
    # New family assets are finished examples, not input to an author's draft.
    family = layout in FAMILY_NAMES
    source = (BASE / "assets" / LAYOUTS["enriched" if family else layout]).read_text(encoding="utf-8")
    contract = json_script(source, "paper-template-contract")
    kinds = {slot["key"]: slot["kind"] for slot in contract["slots"]}
    fields = {
        "TITLE": f"[Author: {selected['name']} title]",
        "DESCRIPTION": selected["outcome"],
        "BRAND": "Paper",
        "DEK": f"[Author: State the reader outcome. {selected['goal']}]",
        "STATUS": "Draft",
        "DATE": "Undated",
        "AUDIENCE": "[Author: Intended readers]",
        "SIDEBAR_NOTE": selected["goal"],
        "FOOTER_HTML": "",
        "HERO_TITLE_HTML": "",
        "TERMINOLOGY_HTML": f"<table>{GLOSSARY_HEADER}<tbody><tr><td>[Author: Actual term]</td>"
                            "<td>[Author: Definition, distinction and material limit]</td></tr></tbody></table>",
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
    if not fields["HERO_TITLE_HTML"]:
        fields["HERO_TITLE_HTML"] = html.escape(fields["TITLE"], quote=True)
    for key, value in fields.items():
        if kinds[key] == "html" and key != "TERMINOLOGY_HTML":
            slot_guard(value)
    fields["TERMINOLOGY_HTML"] = glossary_fragment(fields["TERMINOLOGY_HTML"], normalize_legacy=True)
    if any(node.tag not in {"span", "em", "strong", "code", "br", "small", "sup", "sub", "b", "i"}
           for node in Document(fields["HERO_TITLE_HTML"]).nodes):
        raise ValueError("HERO_TITLE_HTML accepts inline title formatting only.")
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
        terms = ('<div class="paper-terminology" id="terminology"><h3 id="terminology-heading">Glossary</h3>'
                 '{{TERMINOLOGY_HTML}}</div>') if index == 1 else ""
        content = f'{{{{SECTION_{index}_HTML}}}}{terms}'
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
    document = Document(source)
    glossary_section(document, document.by_id("paper"))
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
    body = [node for node in document.nodes if node.inside(main)]
    groups = [node for node in body if node.tag == "section" and node.parent is main]
    headings = [node for node in body if node.tag == "h2"]
    if not 1 <= len(groups) <= 5 or len(headings) != len(groups) or any(node.parent not in groups for node in headings):
        issues.append("Use one to five main sections, each with one direct h2; use h3/h4 for all subsections.")
    if any(not document.prose(node, overview=True) for node in groups):
        issues.append("Every main section needs a useful overview.")
    if document.by_id("component-library") or any("data-template-library" in node.attrs for node in body):
        issues.append("Remove the optional authoring component library from the finished paper.")
    try:
        glossary_section(document, main)
    except ValueError as error:
        issues.append(str(error))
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
    try:
        with path.open("w" if overwrite else "x", encoding="utf-8", newline="\n") as output:
            output.write(content)
    except FileExistsError:
        raise ValueError(f"Refusing to overwrite {path}; use a new output path.") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    init = sub.add_parser("init", help="Create an editable HTML draft, not an approved paper.")
    init.add_argument("output")
    init.add_argument("--type", required=True, choices=[item["id"] for item in catalog()["types"]])
    init.add_argument("--content", help="Optional JSON mapping of the template's text/HTML slots.")
    init.add_argument("--title")
    init.add_argument("--palette", choices=PALETTES, default="azure")
    init.add_argument("--template", choices=LAYOUTS, default="enriched",
                      help="Choose a layout independently of paper type and palette (default: enriched).")
    init.add_argument("--overwrite", action="store_true")
    copy = sub.add_parser("restyle", help="Apply a layout to a new copy of a generated paper.")
    copy.add_argument("paper")
    copy.add_argument("output")
    copy.add_argument("--template", choices=LAYOUTS, required=True)
    check = sub.add_parser("review", help="Check structure and require a substantive, exact-file author review.")
    check.add_argument("paper")
    check.add_argument("--author-review")
    check.add_argument("--checklist", help="Write an unapproved review checklist for the actual file hash.")
    check.add_argument("--overwrite-checklist", action="store_true", help="Replace only the explicitly named review checklist.")
    check.add_argument("--structure-only", action="store_true", help="Do not treat successful structure checks as a ready paper.")
    templates = sub.add_parser("templates", help="Regenerate type starters and layout examples.")
    templates.add_argument("--check", action="store_true")
    themes = sub.add_parser("themes", help="Build CSS-only typography and placement presets without changing document markup.")
    themes.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        if args.command == "init":
            if Path(args.output).suffix.lower() != ".html":
                raise ValueError("The canonical output must be .html.")
            fields = json.loads(Path(args.content).read_text(encoding="utf-8")) if args.content else {}
            if not isinstance(fields, dict):
                raise ValueError("Content must be a JSON object of template fields.")
            if args.title:
                fields["TITLE"] = args.title
            write_new(args.output, scaffold(args.type, fields, args.palette, args.template), args.overwrite)
            print(json.dumps({"status": "draft", "output": args.output, "type": args.type, "template": args.template}))
        elif args.command == "restyle":
            file = Path(args.paper)
            if any(path.suffix.lower() != ".html" for path in (file, Path(args.output))):
                raise ValueError("Restyle requires .html input and output.")
            write_new(args.output, restyle(file.read_bytes().decode("utf-8"), args.template))
            print(json.dumps({"status": "needs-author-review", "output": args.output, "template": args.template}))
        elif args.command == "themes":
            sync_themes(args.check)
            print(json.dumps({"status": "current", "themes": len(PALETTES)}))
        elif args.command == "templates":
            sync_product_story(args.check)
            sync_family_examples(args.check)
            for selected in catalog()["types"]:
                target = BASE / "templates" / f"{selected['id']}.html"
                expected = scaffold(selected["id"])
                if args.check:
                    if not target.exists() or target.read_text(encoding="utf-8") != expected:
                        raise ValueError(f"Stale type starter: {target.name}")
                else:
                    write_new(target, expected, overwrite=True)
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
