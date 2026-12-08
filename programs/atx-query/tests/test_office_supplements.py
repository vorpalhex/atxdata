import zipfile
from atx_query.extraction import extract_pages


def test_docx_supplemental_text_is_not_silently_lost(tmp_path):
    path=tmp_path/'notes.docx'
    with zipfile.ZipFile(path,'w') as z:
        z.writestr('word/document.xml','<document><p><t>Main body</t></p></document>')
        z.writestr('word/header1.xml','<hdr><p><t>Header needle</t></p></hdr>')
        z.writestr('word/footnotes.xml','<footnotes><p><t>Legal footnote needle</t></p></footnotes>')
    text=' '.join(s for _,s in extract_pages(path))
    assert all(s in text for s in ['Main body','Header needle','Legal footnote needle'])


def test_pptx_speaker_notes_remain_with_the_slide(tmp_path):
    path=tmp_path/'notes.pptx'
    with zipfile.ZipFile(path,'w') as z:
        z.writestr('ppt/slides/slide1.xml','<slide><p><t>Slide title</t></p></slide>')
        z.writestr('ppt/slides/_rels/slide1.xml.rels','<Relationships><Relationship Id="r1" Target="../notesSlides/notesSlide1.xml"/></Relationships>')
        z.writestr('ppt/notesSlides/notesSlide1.xml','<notes><p><t>Speaker notes needle</t></p></notes>')
    pages=extract_pages(path)
    assert 'Speaker notes needle' in pages[0][1] and pages[0][0]==1
