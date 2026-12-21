"""Check explicit HTML structure and extract scripts for syntax checks, offline."""

from html.parser import HTMLParser
import json
import re
import sys
from urllib.parse import unquote


VOID = set("area base br col embed hr img input link meta param source track wbr".split())
JS_TYPE = re.compile(r"(?:application|text)/(?:x-)?(?:javascript|ecmascript)(?:1\.[0-5])?$")


class Document(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []
        self.ids = set()
        self.anchors = []
        self.sections = []
        self.root = []
        self.structure = []
        self.scripts = []
        self.script = None

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if len(attrs) != len(attributes):
            raise ValueError("duplicate attribute")
        if not self.stack:
            self.root.append(tag)
        if self.stack == ["html"] or tag in {"html", "head", "body"}:
            self.structure.append((tuple(self.stack), tag))
        if "id" in attrs:
            name = attrs["id"]
            if not name or name in self.ids or any(char.isspace() for char in name):
                raise ValueError("missing, invalid or duplicate ID")
            self.ids.add(name)
        if tag in {"a", "area"}:
            href = attrs.get("href") or ""
            if href.startswith("#") and len(href) > 1:
                self.anchors.append(unquote(href[1:], errors="strict"))
        if tag == "section":
            self.sections.append(attrs.get("id"))
        if tag == "script":
            kind = (attrs.get("type") or "").split(";", 1)[0].strip().lower()
            if kind in {"importmap", "speculationrules"} or kind.endswith(("/json", "+json")):
                kind = "json"
            elif kind in {"", "module"} or JS_TYPE.fullmatch(kind):
                kind = "module" if kind == "module" else "script"
            else:
                kind = None
            self.script = {"type": kind, "text": ""} if kind and "src" not in attrs else None
        for key, value in attributes:
            if key.startswith("on") and value:
                self.scripts.append({"type": "handler", "text": value})
        if tag not in VOID:
            self.stack.append(tag)

    def handle_startendtag(self, tag, attrs):
        if tag not in VOID and not any(part in {"svg", "math"} for part in [*self.stack, tag]):
            raise ValueError("unexpected self-closing HTML element")
        self.handle_starttag(tag, attrs)
        if tag not in VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if not self.stack or self.stack.pop() != tag:
            raise ValueError("unbalanced tag")
        if tag == "script" and self.script is not None:
            self.scripts.append(self.script)
            self.script = None

    def handle_data(self, data):
        if self.script is not None:
            self.script["text"] += data
        if (not self.stack or self.stack == ["html"]) and data.strip("\ufeff \t\r\n\f"):
            raise ValueError("text outside head and body")


def main():
    request = json.loads(sys.stdin.buffer.read())
    doc = Document()
    doc.feed(request["source"])
    doc.close()
    if doc.stack or doc.root != ["html"] or doc.structure != [((), "html"), (("html",), "head"), (("html",), "body")]:
        raise ValueError("unexpected HTML structure")
    if not set(doc.anchors).issubset(doc.ids) or doc.sections != request["expectedSections"]:
        raise ValueError("broken anchor or unexpected section order")
    print(json.dumps(doc.scripts))


if __name__ == "__main__":
    try:
        main()
    except ValueError as error:
        sys.exit(str(error))
