import json
import sys
import xml.etree.ElementTree as ET
import zipfile

with zipfile.ZipFile(sys.argv[1]) as doc:
    part = doc.getinfo("word/document.xml")
    if part.file_size > 4 * 1024 * 1024:
        raise ValueError("Document XML exceeds the extraction limit")
    raw = doc.read(part)
    if b"\x00" in raw or b"<!DOCTYPE" in raw.upper() or b"<!ENTITY" in raw.upper():
        raise ValueError("Unsupported document XML")
    root = ET.fromstring(raw)
    ns = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
    paragraphs = [
        {"locator": f"Paragraph {index}", "text": "".join(node.text or "" for node in p.findall(".//w:t", ns))}
        for index, p in enumerate(root.findall(".//w:p", ns), start=1)
    ]
    print(json.dumps(paragraphs))
