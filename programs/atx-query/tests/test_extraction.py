import hashlib
from pathlib import Path
import zipfile

import pytest

from atx_query.extraction import extract_pages, UnsupportedFormat


@pytest.mark.parametrize('suffix,content,expected', [
    ('.txt','Budget café'.encode('utf-8'),'Budget café'),
    ('.csv','Budget café'.encode('utf-16'),'Budget café'),
    ('.html',b'<html><style>BAD CSS</style><script>BAD JS</script><h1>Budget &amp; Parks</h1><p>Fund trees</p></html>','Budget & Parks'),
])
def test_text_and_html_no_original_writes(tmp_path,suffix,content,expected):
    path=tmp_path/('source'+suffix)
    path.write_bytes(content)
    before = (path.stat().st_mtime_ns,hashlib.sha256(content).hexdigest())
    pages=extract_pages(path)
    assert pages[0][0] == 1 and expected in pages[0][1]
    assert 'BAD' not in pages[0][1]
    assert before == (path.stat().st_mtime_ns,hashlib.sha256(path.read_bytes()).hexdigest())
    assert list(tmp_path.iterdir()) == [path]


def test_pdf_pages_blank_and_fallback(tmp_path, monkeypatch):
    import pymupdf
    path = tmp_path/'budget.pdf'
    doc = pymupdf.open()
    doc.new_page().insert_text((72,72),'Budget first page')
    doc.new_page()
    doc.new_page().insert_text((72,72),'Parks third page')
    doc.save(path)
    doc.close()
    original = path.read_bytes()
    assert [n for n,t in extract_pages(path)] == [1,3]
    monkeypatch.setattr('shutil.which',lambda name: None)
    assert 'third' in dict(extract_pages(path))[3]
    assert path.read_bytes() == original
    blank = tmp_path/'scan.pdf'
    with pymupdf.open() as doc:
        doc.new_page()
        doc.save(blank)
    assert extract_pages(blank) == []


def test_rtf_legacy_missing_and_unsupported(tmp_path, monkeypatch):
    rtf = tmp_path/'budget.rtf'
    rtf.write_text(r'{\rtf1\ansi Budget \b parks\b0\par Trees}')
    assert 'parks' in extract_pages(rtf)[0][1]
    monkeypatch.setattr('shutil.which',lambda name: None)
    doc = tmp_path/'old.doc'
    doc.write_bytes(b'legacy')
    with pytest.raises(RuntimeError,match='antiword|textutil'):
        extract_pages(doc)
    binary = tmp_path/'picture.png'
    binary.write_bytes(b'PNG')
    with pytest.raises(UnsupportedFormat):
        extract_pages(binary)
    link = tmp_path/'link.txt'
    link.symlink_to(binary)
    with pytest.raises(ValueError,match='regular'):
        extract_pages(link)


def archive(path, files):
    with zipfile.ZipFile(path,'w') as z:
        for name, text in files.items():
            z.writestr(name,text)
    return path


@pytest.mark.parametrize('suffix,files,expected', [
    ('.docx', {'word/document.xml':'<document><p><t>City budget</t></p><p><t>Parks funding</t></p></document>'}, [(1,'City budget\nParks funding')]),
    ('.pptx', {'ppt/slides/slide10.xml':'<sld><t>Tenth slide</t></sld>','ppt/slides/slide2.xml':'<sld><t>Second slide</t></sld>'},[(1,'Second slide'),(2,'Tenth slide')]),
    ('.odt', {'content.xml':'<document><p>City budget</p><p>Parks funding</p></document>'},[(1,'City budget\nParks funding')]),
    ('.xlsx', {'xl/sharedStrings.xml':'<sst><si><t>Parks funding</t></si></sst>',
      'xl/workbook.xml':'<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels':'<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/worksheets/sheet1.xml':'<worksheet><sheetData><row><c t="s"><v>0</v></c><c><v>1200</v></c><c t="inlineStr"><is><t>Trees</t></is></c></row></sheetData></worksheet>'},[(1,'Budget\nParks funding\t1200\tTrees')]),
])
def test_office_xml_semantic_text(tmp_path,suffix,files,expected):
    path=archive(tmp_path/('source'+suffix),files)
    before=path.read_bytes()
    assert extract_pages(path) == expected
    assert path.read_bytes() == before
    assert list(tmp_path.iterdir()) == [path]


def test_docx_explicit_page_breaks(tmp_path):
    path=archive(tmp_path/'source.docx', {'word/document.xml': '<document xmlns:w="word"><w:p><w:r><w:t>First page</w:t><w:br w:type="page"/><w:t>Second page</w:t></w:r></w:p></document>'})
    assert extract_pages(path) == [(1,'First page'),(2,'Second page')]


def test_unreadable_and_symlink_directory(tmp_path):
    path=tmp_path/'locked.txt'
    path.write_text('secret')
    path.chmod(0)
    try:
        with pytest.raises((ValueError, PermissionError)):
            extract_pages(path)
    finally:
        path.chmod(0o600)
    link=tmp_path/'linked'
    link.symlink_to(tmp_path,target_is_directory=True)
    with pytest.raises(ValueError,match='regular|symlink'):
        extract_pages(link/'locked.txt')


def test_zip_expansion_bounded(tmp_path, monkeypatch):
    import atx_query.extraction as extraction
    monkeypatch.setattr(extraction,'MAX_ZIP_BYTES',32)
    path=archive(tmp_path/'large.docx',{'word/document.xml':'x'*100})
    with pytest.raises(ValueError,match='ZIP|expansion'):
        extract_pages(path)
