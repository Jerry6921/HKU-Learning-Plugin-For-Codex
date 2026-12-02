"""Read-only page adapter for the bundled learning workspace."""

from __future__ import annotations

from datetime import date
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory

from pypdf import PdfReader, PdfWriter
from pypdf.errors import PdfReadError

from hsas.application.text_tokens import tokenize
from hsas.core.ports import HIQSPortError
from hsas.core.services.materials import MaterialQueryService
from hsas.infrastructure.runtime import get_runtime_paths


PAGE_REFERENCE = re.compile(r"(?:\b(?:page|slide)s?\s*(\d+)|第\s*([\d零〇一二三四五六七八九十百]+)\s*[页頁张張]|\bp\.?\s*(\d+))", re.IGNORECASE)
PAGE_HEADER = re.compile(r"^--- Page (\d+) ---[ \t]*$", re.MULTILINE)
COURSE_ID = re.compile(r"[0-9]{1,20}")
MATERIAL_ID = re.compile(r"[0-9a-f]{24}")
TEXT_LIMIT = 12_000
PAST_LABEL = re.compile(r"past (?:papers?|exams?|quizzes)|previous (?:papers?|exams?)|歷年|往年|历年|真題|真题", re.I)
EXAM_LABEL = re.compile(r"\b(?:exams?|examination|midterm|question paper|final paper)\b|\b(?:test|quiz)\s*\d|試卷|试卷", re.I)
EXCLUDE_LABEL = re.compile(r"\b(?:solutions?|answers?|marking|revision|review|instructions?|schedule|syllabus|mock|sample)\b", re.I)
QUESTION_LABEL = re.compile(r"\bquestions?\b|^\s*(?:Q\s*)?\d+[.)]\s|\b(?:calculate|compute|prove|differentiate|evaluate|determine|derive|find|explain|show)\b|第[一二三四五六七八九十0-9]+題", re.I | re.M)
COMMON_TERMS = frozenset("the this that these those from with and for are not you your can will has have which show find answer question explain calculate marks marks given used need using solution course notes result".split())



def _documents(service: MaterialQueryService, course_id: str | None = None) -> list[dict]:
    if course_id is not None and not COURSE_ID.fullmatch(course_id):
        raise ValueError("课程编号无效。")
    manifest = service.manifest([course_id] if course_id else None)
    return [
        document for document in manifest["documents"]
        if document["original_available"] and (
            document["content_type"] == "application/pdf"
            or document["filename"].lower().endswith(".pdf")
        )
    ]


def _material(document: dict) -> dict:
    return {
        "id": hashlib.sha256(document["evidence_id"].encode()).hexdigest()[:24],
        "title": document["filename"],
        "courseTitle": document["course_title"],
        "activity": document["activity_name"],
        "pageCount": document["unit_count"] or None,
        "evidenceId": document["evidence_id"],
        "revision": document["sha256"],
    }


def courses(service: MaterialQueryService) -> list[dict]:
    by_course: dict[str, dict] = {}
    for document in _documents(service):
        course_id = document["course_id"]
        entry = by_course.setdefault(course_id, {
            "id": course_id, "title": document["course_title"], "materialCount": 0,
        })
        entry["materialCount"] += 1
    return sorted(by_course.values(), key=lambda course: (course["title"], course["id"]))


def materials(service: MaterialQueryService, course_id: str) -> list[dict]:
    return [_material(document) for document in _documents(service, course_id)]


def _document(service: MaterialQueryService, course_id: str, material_id: str) -> dict:
    if not MATERIAL_ID.fullmatch(material_id):
        raise ValueError("讲义编号无效。")
    document = next(
        (doc for doc in _documents(service, course_id) if _material(doc)["id"] == material_id),
        None,
    )
    if document is None:
        raise ValueError("这份 PDF 已移走，或不属于所选课程。")
    return document


def selected_page(
    service: MaterialQueryService, course_id: str, material_id: str, page: int, revision: str = "",
) -> bytes:
    if not 1 <= page <= 10_000:
        raise ValueError("讲义页码无效。")
    document = _document(service, course_id, material_id)
    if revision and document["sha256"] != revision:
        raise ValueError("讲义版本有更新，请重新回答以加载该页。")
    file_path, _ = service.resolve_file(document["relative_path"])
    with file_path.open("rb") as stream:
        reader = PdfReader(stream)
        page_count = len(reader.pages)
        if page > page_count:
            raise ValueError(f"这份 PDF 只有 {page_count} 页。")
        selected = reader.pages[page - 1]
        writer = PdfWriter()
        writer.add_page(selected, excluded_keys=("/Annots", "/AA"))
        output = io.BytesIO()
        writer.write(output)
        return output.getvalue()


def slide_png(pdf: bytes) -> bytes:
    with TemporaryDirectory(prefix="hiqs-slide-") as temporary:
        incoming = Path(temporary) / "slide.pdf"
        output = Path(temporary) / "slide.png"
        incoming.write_bytes(pdf)
        try:
            subprocess.run(
                ["/usr/bin/sips", "-s", "format", "png", "-Z", "1600", str(incoming), "--out", str(output)],
                check=True, capture_output=True, timeout=8,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise ValueError("暂时无法生成原页图片。") from exc
        return output.read_bytes()


def _indexed_pages(root: Path, document: dict) -> dict[int, str]:
    relative = document["text_relative_path"] if document["text_available"] else None
    if not relative:
        return {}
    source = (root / relative).resolve()
    if not source.is_relative_to(root.resolve()) or not source.is_file():
        return {}
    text = source.read_text(encoding="utf-8", errors="replace")
    markers = list(PAGE_HEADER.finditer(text))
    pages = {}
    for index, marker in enumerate(markers):
        end = markers[index + 1].start() if index + 1 < len(markers) else len(text)
        pages[int(marker.group(1))] = text[marker.end():end].strip()
    return pages


def _page_number(label: str) -> int:
    if label.isdecimal():
        return int(label)
    digits = {char: digit for digit, char in enumerate("零一二三四五六七八九")}
    digits["〇"] = 0
    if all(char in digits for char in label):
        return int("".join(str(digits[char]) for char in label))
    total = current = 0
    for char in label:
        if char in digits:
            current = digits[char]
        elif char in "十百":
            total += (current or 1) * (10 if char == "十" else 100)
            current = 0
    return total + current


def deck_context(
    service: MaterialQueryService, course_id: str, material_id: str,
    question: str, prior_pages: list[int], next_after: int | None = None, focus_pages: list[int] | None = None,
) -> dict:
    document = _document(service, course_id, material_id)
    file_path, _ = service.resolve_file(document["relative_path"])
    with file_path.open("rb") as stream:
        reader = PdfReader(stream)
        count = len(reader.pages)
        if type(next_after) is int and next_after >= count:
            return {**_material(document), "pageCount": count, "excerpts": [], "complete": True}
        explicit = focus_pages or ([next_after + 1] if type(next_after) is int else list(dict.fromkeys(
            _page_number(next(group for group in match.groups() if group is not None))
            for match in PAGE_REFERENCE.finditer(question)
        )))
        if any(page < 1 or page > count for page in explicit):
            raise ValueError(f"这份讲义共有 {count} 页，请核对页码。")
        indexed = _indexed_pages(service.resources_dir, document)
        terms = set(tokenize(question))
        candidates = [page for page in sorted(indexed) if 1 <= page <= count and indexed[page]]
        scores = {
            page: len(terms.intersection(tokenize(indexed[page])))
            for page in candidates
        }
        matches = sorted((page for page in candidates if scores[page]), key=lambda page: (-scores[page], page))
        prior = [page for page in prior_pages if type(page) is int and 1 <= page <= count]
        chosen = explicit or list(dict.fromkeys([*matches[:3], *prior[:2], *(candidates or range(1, count + 1))[:3]]))
        excerpts = []
        remaining = TEXT_LIMIT
        for number in chosen[:5 if explicit else 4]:
            raw = indexed.get(number) or (reader.pages[number - 1].extract_text() or "").strip()
            text = raw[:min(3500, remaining)]
            excerpts.append({"page": number, "text": text, "truncated": len(text) < len(raw)})
            remaining -= len(text)
            if remaining <= 0:
                break
    return {
        **_material(document), "courseTitle": document["course_title"],
        "pageCount": count, "excerpts": excerpts, "explicit": bool(explicit),
    }


def deck_outline(service: MaterialQueryService, course_id: str, material_id: str) -> dict:
    document = _document(service, course_id, material_id)
    indexed = _indexed_pages(service.resources_dir, document)
    file_path, _ = service.resolve_file(document["relative_path"])
    pages = []
    originals: dict[bytes, int] = {}
    with file_path.open("rb") as stream:
        for number, page in enumerate(PdfReader(stream).pages, 1):
            raw = indexed[number] if number in indexed else page.extract_text() or ""
            lines = [line.strip() for line in raw.splitlines() if any(char.isalpha() for char in line)]
            heading = lines[0][:120] if lines else ""
            normalized = " ".join(raw.split())
            duplicate_key = hashlib.sha256(normalized.encode()).hexdigest()[:16] if len(normalized) >= 90 else ""
            original = None
            try:
                contents = page.get_contents()
                if contents is not None:
                    layout = (tuple(page.mediabox), tuple(page.cropbox), page.rotation,
                              *(page.get(key) for key in ("/UserUnit", "/Resources", "/Annots", "/Group")))
                    signature = hashlib.sha256(repr(layout).encode() + b"\x00" + contents.get_data()).digest()
                    match = originals.setdefault(signature, number)
                    original = match if match != number else None
            except (PdfReadError, NotImplementedError):
                pass
            pages.append({"page": number, "heading": heading, "text": " ".join(lines[1:])[:340],
                          "sameText": duplicate_key, "identicalTo": original})
    return {**_material(document), "pageCount": len(pages), "pages": pages}


def _is_past_paper(document: dict) -> bool:
    title = re.sub(r"[_-]+", " ", document["filename"])
    activity = re.sub(r"[_-]+", " ", document["activity_name"] or "")
    if EXCLUDE_LABEL.search(title):
        return False
    if PAST_LABEL.search(title + " " + activity):
        return True
    years = [int(value) for value in re.findall(r"(?<!\d)(?:19|20)\d{2}(?!\d)", title)]
    return bool(EXAM_LABEL.search(title) and any(year < date.today().year for year in years))


def past_papers(service: MaterialQueryService, course_id: str, query: str) -> list[dict]:
    terms = set(tokenize(query[:14_000])) - COMMON_TERMS
    if not terms:
        return []
    candidates = []
    for document in _documents(service, course_id):
        if not _is_past_paper(document):
            continue
        try:
            pages = _indexed_pages(service.resources_dir, document)
            if not pages:
                file_path, _ = service.resolve_file(document["relative_path"])
                with file_path.open("rb") as stream:
                    reader = PdfReader(stream)
                    pages = {n: page.extract_text() or "" for n, page in enumerate(reader.pages[:40], 1)}
        except (OSError, ValueError, HIQSPortError, PdfReadError):
            continue
        for page, text in pages.items():
            if not QUESTION_LABEL.search(text):
                continue
            overlap = terms.intersection(tokenize(text))
            if len(overlap) < 2 and not any(len(term) >= 6 for term in overlap):
                continue
            score = sum(min(len(term), 12) for term in overlap)
            if score:
                candidates.append((score, {
                    "title": document["filename"], "evidenceId": document["evidence_id"],
                    "page": page, "text": text.strip()[:3200],
                }))
    candidates.sort(key=lambda item: (-item[0], item[1]["title"], item[1]["page"]))
    return [candidate for _, candidate in candidates[:4]]


def main() -> None:
    service = MaterialQueryService(get_runtime_paths().resources_dir)
    action, *args = sys.argv[1:]
    try:
        if action == "courses" and not args:
            result = courses(service)
        elif action == "materials" and len(args) == 1:
            result = materials(service, args[0])
        elif action in {"pdf", "slide"} and len(args) in (3, 4):
            pdf = selected_page(service, args[0], args[1], int(args[2]), *args[3:])
            result = slide_png(pdf) if action == "slide" else pdf
        elif action == "past-papers" and len(args) == 1:
            result = past_papers(service, args[0], json.load(sys.stdin)["query"])
        elif action == "context" and len(args) == 2:
            request = json.load(sys.stdin)
            result = deck_context(service, *args, request["question"], request["priorPages"],
                                  request.get("nextAfter"), request.get("focusPages"))
        elif action == "outline" and len(args) == 2:
            result = deck_outline(service, *args)
        else:
            raise ValueError("读取参数无效。")
    except (HIQSPortError, OSError, ValueError, KeyError) as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        raise SystemExit(2) from None
    if isinstance(result, bytes):
        sys.stdout.buffer.write(result)
    else:
        print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
