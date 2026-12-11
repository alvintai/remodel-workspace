import json
import posixpath
import re
import sys
import xml.etree.ElementTree as ET
import zipfile

NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"


def read_part(book, name):
    info = book.getinfo(name)
    if info.file_size > 16 * 1024 * 1024 or info.flag_bits & 1:
        raise ValueError("Oversized or encrypted workbook part")
    raw = book.read(info)
    if b"\x00" in raw or b"<!DOCTYPE" in raw.upper() or b"<!ENTITY" in raw.upper():
        raise ValueError("Unsupported workbook XML")
    return ET.fromstring(raw)


def text(node):
    return "".join(item.text or "" for item in node.iter(NS + "t"))


def column(label):
    index = 0
    for letter in label:
        index = 26 * index + ord(letter) - 64
    return index - 1


if len(sys.argv) > 2 and sys.argv[2] == "pptx":
    drawing = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
    presentation = "{http://schemas.openxmlformats.org/presentationml/2006/main}"
    with zipfile.ZipFile(sys.argv[1]) as deck:
        order = read_part(deck, "ppt/presentation.xml")
        relations = {item.attrib["Id"]: item.attrib["Target"]
                     for item in read_part(deck, "ppt/_rels/presentation.xml.rels")
                     if item.get("TargetMode") != "External"}
        slides = order.findall(f"{presentation}sldIdLst/{presentation}sldId")
        if not slides or len(slides) > 150:
            raise ValueError("Use a presentation with 1–150 slides")
        excerpts = []
        for index, slide in enumerate(slides, 1):
            target = relations[slide.get(REL + "id")]
            path = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join("ppt", target))
            if not path.startswith("ppt/slides/"):
                raise ValueError("Invalid slide relationship")
            for paragraph, item in enumerate(read_part(deck, path).iter(drawing + "p"), 1):
                value = "".join(node.text or "" for node in item.iter(drawing + "t")).strip()
                if value:
                    excerpts.append({"locator": f"Slide {index}, paragraph {paragraph}", "text": value[:4000]})
        print(json.dumps(excerpts))
    sys.exit(0)


with zipfile.ZipFile(sys.argv[1]) as book:
    document = read_part(book, "xl/workbook.xml")
    relations = {item.attrib["Id"]: item.attrib["Target"]
                 for item in read_part(book, "xl/_rels/workbook.xml.rels")
                 if item.get("TargetMode") != "External"}
    shared = [text(item) for item in read_part(book, "xl/sharedStrings.xml")] if "xl/sharedStrings.xml" in book.namelist() else []
    styles = read_part(book, "xl/styles.xml") if "xl/styles.xml" in book.namelist() else None
    formats = {}
    date_styles = set()
    if styles is not None:
        formats = {int(item.get("numFmtId")): item.get("formatCode", "")
                   for item in styles.findall(f"{NS}numFmts/{NS}numFmt")}
        for index, item in enumerate(styles.findall(f"{NS}cellXfs/{NS}xf")):
            fmt = int(item.get("numFmtId", 0))
            pattern = re.sub(r'"[^"]*"|\\.', "", formats.get(fmt, "")).lower()
            if fmt in {*range(14, 23), 45, 46, 47} or re.search(r"[dy]", pattern):
                date_styles.add(index)
    properties = document.find(NS + "workbookPr")
    epoch = "1904" if properties is not None and properties.get("date1904") in ("1", "true") else "1900"
    sheets = []
    for sheet in document.findall(f"{NS}sheets/{NS}sheet"):
        if len(sheets) == 20:
            raise ValueError("Workbook contains more than 20 tabs")
        target = relations[sheet.get(REL + "id")]
        path = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join("xl", target))
        if not path.startswith("xl/"):
            raise ValueError("Invalid worksheet relationship")
        rows = []
        for row in read_part(book, path).findall(f"{NS}sheetData/{NS}row"):
            number = int(row.get("r", len(rows) + 1))
            if number > 5000:
                raise ValueError("A worksheet exceeds row 5000")
            cells = {}
            for item in row:
                coord = re.fullmatch(r"([A-Z]+)\d+", item.get("r", ""))
                if not coord:
                    continue
                idx = column(coord[1])
                if idx >= 100:
                    raise ValueError("A worksheet exceeds 100 columns")
                value = item.findtext(NS + "v", "")
                kind = item.get("t", "")
                if kind == "s" and value:
                    value = shared[int(value)]
                elif kind == "inlineStr":
                    value = text(item)
                elif kind == "b" and value:
                    value = "TRUE" if value == "1" else "FALSE"
                formula = item.findtext(NS + "f")
                is_date = int(item.get("s", 0)) in date_styles and kind in ("", "n")
                if formula is not None or value:
                    cells[idx] = {"value": value[:4000], "formula": formula[:1000] if formula is not None else None,
                                  "serialDate": is_date, "error": kind == "e"}
            if cells:
                rows.append({"number": number, "cells": cells})
        sheets.append({"name": sheet.get("name"), "rows": rows, "epoch": epoch})
    print(json.dumps(sheets))
