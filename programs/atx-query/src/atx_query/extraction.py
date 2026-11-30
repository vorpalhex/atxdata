"""Read source text without conversions or sidecar files in the archive."""
from html.parser import HTMLParser
from pathlib import Path
import os
import posixpath
import re
import shutil
import subprocess
import zipfile
from xml.etree import ElementTree as ET

MAX_ZIP_BYTES = 128 * 1024 * 1024
MAX_ZIP_MEMBERS = 10000
SUBPROCESS_TIMEOUT = 60


def _run(args):
    try:
        result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=SUBPROCESS_TIMEOUT, check=True)
    except (subprocess.SubprocessError, OSError) as exc:
        raise RuntimeError(f'Extractor {args[0]} failed: {exc}') from exc
    return result.stdout.decode('utf-8', errors='replace')


def _pdf(path):
    tool = shutil.which('pdftotext')
    if tool:
        try:
            return _pages(_run([tool, '-enc', 'UTF-8', '-layout', str(path), '-']).split('\f'))
        except RuntimeError:
            pass  # Broken/missing poppler is recoverable with PyMuPDF.
    try:
        import pymupdf
    except ImportError as exc:
        raise RuntimeError('PDF extraction requires pdftotext or PyMuPDF') from exc
    with pymupdf.open(path) as doc:
        return _pages([page.get_text() for page in doc])


def _local(tag):
    return tag.rsplit('}', 1)[-1]


def _xml(z, name):
    raw = z.read(name)
    if b'<!DOCTYPE' in raw.upper() or b'<!ENTITY' in raw.upper():
        raise ValueError('Unsafe XML declarations in Office archive')
    return ET.fromstring(raw)


def _paragraphs(root):
    paragraphs = [''.join(p.itertext()) for p in root.iter() if _local(p.tag) in {'p', 'h'}]
    if paragraphs:
        return '\n'.join(paragraphs)
    return '\n'.join(n.text or '' for n in root.iter() if _local(n.tag) == 't')


def _relationships(z, name, base):
    return {n.attrib['Id']: posixpath.normpath(posixpath.join(base,n.attrib['Target'].lstrip('/'))) if not n.attrib['Target'].startswith('/') else n.attrib['Target'].lstrip('/')
            for n in _xml(z,name) if n.attrib.get('TargetMode') != 'External'}


def _xlsx(z):
    strings = []
    if 'xl/sharedStrings.xml' in z.namelist():
        strings = [''.join(n.text or '' for n in si.iter() if _local(n.tag)=='t') for si in _xml(z,'xl/sharedStrings.xml')]
    rels = _relationships(z,'xl/_rels/workbook.xml.rels','xl')
    pages = []
    for sheet in _xml(z,'xl/workbook.xml').iter():
        if _local(sheet.tag) != 'sheet':
            continue
        rid = next(v for k,v in sheet.attrib.items() if _local(k)=='id')
        lines = [sheet.attrib.get('name','')]
        for row in _xml(z,rels[rid]).iter():
            if _local(row.tag) != 'row':
                continue
            cells = []
            for cell in row:
                value = next((n.text or '' for n in cell if _local(n.tag)=='v'), '')
                kind = cell.attrib.get('t')
                if kind == 's':
                    value = strings[int(value)]
                elif kind == 'inlineStr':
                    value = ''.join(n.text or '' for n in cell.iter() if _local(n.tag)=='t')
                elif kind == 'b':
                    value = 'TRUE' if value == '1' else 'FALSE'
                cells.append(value)
            lines.append('\t'.join(cells))
        pages.append('\n'.join(lines))
    return _pages(pages)


def _word_pages(root):
    parts = []
    for node in root.iter():
        tag = _local(node.tag)
        if tag == 't':
            parts.append(node.text or '')
        elif tag == 'tab':
            parts.append('\t')
        elif tag == 'br':
            parts.append('\f' if any(_local(k)=='type' and v=='page' for k,v in node.attrib.items()) else '\n')
        elif tag == 'p':
            parts.append('\n')
    return _pages(''.join(parts).split('\f'))


def _office(path):
    with zipfile.ZipFile(path) as z:
        infos = z.infolist()
        if len(infos) > MAX_ZIP_MEMBERS or sum(i.file_size for i in infos) > MAX_ZIP_BYTES:
            raise ValueError('Office ZIP expansion exceeds safety limit')
        if path.suffix.lower() == '.xlsx':
            return _xlsx(z)
        if path.suffix.lower() == '.pptx':
            names = sorted((n for n in z.namelist() if re.fullmatch(r'ppt/slides/slide\d+\.xml',n)), key=lambda n:int(re.search(r'(\d+)\.xml$',n)[1]))
            if 'ppt/presentation.xml' in z.namelist() and 'ppt/_rels/presentation.xml.rels' in z.namelist():
                rels = _relationships(z,'ppt/_rels/presentation.xml.rels','ppt')
                names = [rels[next(v for k,v in n.attrib.items() if k.endswith('}id'))] for n in _xml(z,'ppt/presentation.xml').iter() if _local(n.tag)=='sldId']
            slides = []
            for name in names:
                text = _paragraphs(_xml(z, name))
                rel_path = posixpath.join(posixpath.dirname(name), '_rels', posixpath.basename(name) + '.rels')
                if rel_path in z.namelist():
                    targets = _relationships(z, rel_path, posixpath.dirname(name)).values()
                    for target in targets:
                        if re.fullmatch(r'ppt/notesSlides/notesSlide\d+\.xml', target):
                            text += '\nSpeaker notes:\n' + _paragraphs(_xml(z, target))
                slides.append(text)
            return _pages(slides)
        if path.suffix.lower() == '.docx':
            pages = _word_pages(_xml(z, 'word/document.xml'))
            number = max((n for n, _ in pages), default=0)
            for name in sorted(z.namelist()):
                if re.fullmatch(r'word/(?:header\d*|footer\d*|footnotes|endnotes)\.xml', name):
                    text = _paragraphs(_xml(z, name)).strip()
                    if text:
                        number += 1
                        pages.append((number, name + ':\n' + text))
            return pages
        return _pages([_paragraphs(_xml(z, 'content.xml'))])


class UnsupportedFormat(ValueError):
    """The source format has no supported text extractor."""


class _HTMLText(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.hidden = 0
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style'):
            self.hidden += 1
        elif not self.hidden:
            self.parts.append('\n')

    def handle_endtag(self, tag):
        if tag in ('script', 'style') and self.hidden:
            self.hidden -= 1
        elif not self.hidden:
            self.parts.append('\n')

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)


def _decode(raw):
    return raw.decode('utf-16' if raw.startswith((b'\xff\xfe', b'\xfe\xff')) else 'utf-8-sig')


def _pages(texts):
    return [(n, text.strip()) for n, text in enumerate(texts, 1) if text.strip()]


def extract_pages(path: Path) -> list[tuple[int, str]]:
    """Return nonempty numbered text units, keeping gaps for empty PDF pages.

    PDF units are physical pages; PPTX/XLSX units are slides/sheets. DOCX
    splits explicit page breaks only, not rendered layout. ODT and plain
    text are one logical unit. Image-only PDFs yield [] (no OCR).
    """
    path = Path(path).absolute()
    if any(p.is_symlink() for p in (path, *path.parents)) or not path.is_file():
        raise ValueError(f'Not a regular readable source file (symlinks forbidden): {path}')
    if not os.access(path, os.R_OK):
        raise PermissionError(f'Unreadable source file: {path}')
    suffix = path.suffix.lower()
    with path.open('rb') as stream:
        if stream.read(5) == b'%PDF-':
            return _pdf(path)
    if suffix in {'.txt', '.md', '.csv', '.tsv', '.json', '.xml', '.html', '.htm'}:
        text = _decode(path.read_bytes())
        if suffix in {'.html', '.htm'}:
            parser = _HTMLText()
            parser.feed(text)
            text = ''.join(parser.parts)
        return _pages([text])
    if suffix == '.pdf':
        return _pdf(path)
    if suffix in {'.docx', '.pptx', '.xlsx', '.odt'}:
        return _office(path)
    if suffix == '.rtf':
        try:
            from striprtf.striprtf import rtf_to_text
        except ImportError as exc:
            raise RuntimeError('RTF extraction requires striprtf') from exc
        return _pages([rtf_to_text(path.read_bytes().decode('latin-1'))])
    if suffix == '.doc':
        antiword = shutil.which('antiword')
        if antiword:
            return _pages(_run([antiword, '-m', 'UTF-8.txt', str(path)]).split('\f'))
        textutil = shutil.which('textutil')
        if textutil:
            return _pages(_run([textutil, '-convert', 'txt', '-stdout', '-encoding', 'UTF-8', str(path)]).split('\f'))
        raise RuntimeError('Legacy DOC extraction requires antiword or macOS textutil')
    raise UnsupportedFormat(f'Unsupported source format: {suffix or "(none)"}')
