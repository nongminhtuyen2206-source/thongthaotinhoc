"""
xlsx_exporter.py - Bộ xuất file Excel (.xlsx) chuẩn OOXML thuần Python (dùng zipfile + XML).
Hỗ trợ nhiều sheet, tiêu đề banner đậm, header bảng xanh dương, định dạng số 0.00,
tô màu cảnh báo gian lận / điểm Giỏi, tự căn độ rộng cột và AutoFilter.
"""

import io
import re
import zipfile
from typing import Any, Dict, List, Optional
from xml.sax.saxutils import escape

# Loại bỏ ký tự điều khiển XML 1.0 không hợp lệ (trừ \t, \n, \r)
_INVALID_XML_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")

STYLE_DEFAULT = 0
STYLE_TITLE = 1
STYLE_SUBTITLE = 2
STYLE_HEADER = 3
STYLE_CELL = 4
STYLE_CELL_NUM_INT = 5
STYLE_CELL_NUM_DEC = 6
STYLE_CELL_GOOD = 7
STYLE_CELL_WARN = 8
STYLE_CELL_DANGER = 9
STYLE_CELL_CENTER = 10


def _clean_xml_text(val: Any) -> str:
    if val is None:
        return ""
    s = _INVALID_XML_RE.sub("", str(val))
    return escape(s)


def _col_letter(idx_1based: int) -> str:
    res = []
    n = idx_1based
    while n > 0:
        n, rem = divmod(n - 1, 26)
        res.append(chr(65 + rem))
    return "".join(reversed(res))


def _sanitize_sheet_name(name: str, fallback: str) -> str:
    cleaned = re.sub(r'[:\\/?*\[\]]', "_", (name or fallback).strip())
    if not cleaned:
        cleaned = fallback
    return cleaned[:31]


def _build_styles_xml() -> str:
    return """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="0.00"/>
  </numFmts>
  <fonts count="7">
    <font><sz val="11"/><name val="Calibri"/><color rgb="FF0F172A"/></font>
    <font><b/><sz val="14"/><name val="Calibri"/><color rgb="FFFFFFFF"/></font>
    <font><i/><sz val="10"/><name val="Calibri"/><color rgb="FF475569"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/><color rgb="FFFFFFFF"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/><color rgb="FF166534"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/><color rgb="FF92400E"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/><color rgb="FF991B1B"/></font>
  </fonts>
  <fills count="8">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF0F294A"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1D4ED8"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFDCFCE7"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF3C7"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEE2E2"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="11">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="1" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="164" fontId="4" fillId="5" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="5" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="6" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
  </cellXfs>
</styleSheet>"""


def _build_cell_xml(ref: str, value: Any, style_id: int) -> str:
    if value is None:
        return f'<c r="{ref}" s="{style_id}"/>'
    if isinstance(value, bool):
        num = 1 if value else 0
        return f'<c r="{ref}" s="{style_id}" t="n"><v>{num}</v></c>'
    if isinstance(value, (int, float)):
        return f'<c r="{ref}" s="{style_id}" t="n"><v>{value}</v></c>'
    txt = _clean_xml_text(value)
    return f'<c r="{ref}" s="{style_id}" t="inlineStr"><is><t xml:space="preserve">{txt}</t></is></c>'


def _build_sheet_xml(sheet: Dict[str, Any]) -> str:
    headers: List[str] = sheet.get("headers") or []
    rows: List[List[Any]] = sheet.get("rows") or []
    title: str = sheet.get("title") or ""
    subtitle: str = sheet.get("subtitle") or ""
    row_styles: List[Optional[int]] = sheet.get("row_styles") or []
    custom_widths: Optional[List[int]] = sheet.get("col_widths")

    num_cols = max(len(headers), max((len(r) for r in rows), default=1), 1)
    widths = [12.0] * num_cols
    for c_idx, h in enumerate(headers):
        widths[c_idx] = max(widths[c_idx], min(48.0, len(str(h)) + 6.0))
    for r in rows:
        for c_idx, val in enumerate(r):
            if c_idx < num_cols and val is not None:
                line_max = max((len(p) for p in str(val).splitlines()), default=0)
                widths[c_idx] = max(widths[c_idx], min(54.0, line_max + 4.0))
    if custom_widths:
        for i, w in enumerate(custom_widths):
            if i < num_cols and w:
                widths[i] = float(w)

    cols_xml = "<cols>" + "".join(
        f'<col min="{i + 1}" max="{i + 1}" width="{widths[i]:.1f}" customWidth="1"/>'
        for i in range(num_cols)
    ) + "</cols>"

    sheet_rows_xml: List[str] = []
    merges: List[str] = []
    cur_row = 1

    if title:
        cells = [_build_cell_xml(f"A{cur_row}", title, STYLE_TITLE)]
        for c_idx in range(2, num_cols + 1):
            cells.append(f'<c r="{_col_letter(c_idx)}{cur_row}" s="{STYLE_TITLE}"/>')
        sheet_rows_xml.append(f'<row r="{cur_row}" ht="28" customHeight="1">{"".join(cells)}</row>')
        if num_cols > 1:
            merges.append(f"A{cur_row}:{_col_letter(num_cols)}{cur_row}")
        cur_row += 1

    if subtitle:
        cells = [_build_cell_xml(f"A{cur_row}", subtitle, STYLE_SUBTITLE)]
        for c_idx in range(2, num_cols + 1):
            cells.append(f'<c r="{_col_letter(c_idx)}{cur_row}" s="{STYLE_SUBTITLE}"/>')
        sheet_rows_xml.append(f'<row r="{cur_row}" ht="20" customHeight="1">{"".join(cells)}</row>')
        if num_cols > 1:
            merges.append(f"A{cur_row}:{_col_letter(num_cols)}{cur_row}")
        cur_row += 1

    header_row_idx = cur_row
    if headers:
        h_cells = []
        for c_idx, h in enumerate(headers, start=1):
            h_cells.append(_build_cell_xml(f"{_col_letter(c_idx)}{cur_row}", h, STYLE_HEADER))
        sheet_rows_xml.append(f'<row r="{cur_row}" ht="24" customHeight="1">{"".join(h_cells)}</row>')
        cur_row += 1

    for r_i, row_vals in enumerate(rows):
        override_style = row_styles[r_i] if r_i < len(row_styles) else None
        r_cells = []
        for c_idx in range(num_cols):
            val = row_vals[c_idx] if c_idx < len(row_vals) else ""
            if override_style is not None:
                st = override_style
            elif isinstance(val, bool):
                st = STYLE_CELL_CENTER
            elif isinstance(val, int):
                st = STYLE_CELL_NUM_INT
            elif isinstance(val, float):
                st = STYLE_CELL_NUM_DEC
            else:
                st = STYLE_CELL
            r_cells.append(_build_cell_xml(f"{_col_letter(c_idx + 1)}{cur_row}", val, st))
        sheet_rows_xml.append(f'<row r="{cur_row}">{"".join(r_cells)}</row>')
        cur_row += 1

    merge_xml = ""
    if merges:
        merge_xml = f'<mergeCells count="{len(merges)}">' + "".join(
            f'<mergeCell ref="{m}"/>' for m in merges
        ) + "</mergeCells>"

    autofilter_xml = ""
    if headers and rows:
        last_row = header_row_idx + len(rows)
        autofilter_xml = f'<autoFilter ref="A{header_row_idx}:{_col_letter(num_cols)}{last_row}"/>'

    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f"{cols_xml}"
        f'<sheetData>{"".join(sheet_rows_xml)}</sheetData>'
        f"{autofilter_xml}"
        f"{merge_xml}"
        "</worksheet>"
    )


def build_xlsx_bytes(sheets: List[Dict[str, Any]]) -> bytes:
    """Tạo file Excel (.xlsx) hoàn chỉnh trong bộ nhớ từ danh sách sheet."""
    if not sheets:
        sheets = [{"name": "Sheet1", "headers": ["Thông báo"], "rows": [["Không có dữ liệu"]]}]

    used_names = set()
    normalized_sheets = []
    for i, s in enumerate(sheets, start=1):
        base_nm = _sanitize_sheet_name(s.get("name", f"Sheet{i}"), f"Sheet{i}")
        nm = base_nm
        suffix = 1
        while nm in used_names:
            suf_txt = f"_{suffix}"
            nm = base_nm[: 31 - len(suf_txt)] + suf_txt
            suffix += 1
        used_names.add(nm)
        normalized_sheets.append((nm, s))

    content_types_overrides = [
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    ]
    workbook_sheets_xml = []
    workbook_rels_xml = [
        '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    ]

    for idx, (nm, _) in enumerate(normalized_sheets, start=1):
        content_types_overrides.append(
            f'<Override PartName="/xl/worksheets/sheet{idx}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        )
        workbook_sheets_xml.append(
            f'<sheet name="{_clean_xml_text(nm)}" sheetId="{idx}" r:id="rId{idx}"/>'
        )
        workbook_rels_xml.append(
            f'<Relationship Id="rId{idx}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{idx}.xml"/>'
        )

    content_types_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        f'{"".join(content_types_overrides)}'
        "</Types>"
    )

    root_rels_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
        "</Relationships>"
    )

    workbook_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        f'<sheets>{"".join(workbook_sheets_xml)}</sheets>'
        "</workbook>"
    )

    wb_rels_doc = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        f'{"".join(workbook_rels_xml)}'
        "</Relationships>"
    )

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types_xml.encode("utf-8"))
        zf.writestr("_rels/.rels", root_rels_xml.encode("utf-8"))
        zf.writestr("xl/workbook.xml", workbook_xml.encode("utf-8"))
        zf.writestr("xl/_rels/workbook.xml.rels", wb_rels_doc.encode("utf-8"))
        zf.writestr("xl/styles.xml", _build_styles_xml().encode("utf-8"))
        for idx, (_, sheet_dict) in enumerate(normalized_sheets, start=1):
            zf.writestr(f"xl/worksheets/sheet{idx}.xml", _build_sheet_xml(sheet_dict).encode("utf-8"))

    return buf.getvalue()
