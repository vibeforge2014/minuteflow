//
//  ExportDocumentRenderers.swift
//  MeetingAssistant
//
//  富文档导出：把导出用 Markdown 解析成块（标题/小节/列表/段落/表格），再分别排成
//  A4 PDF（TextKit 分页 + UIGraphicsPDFRenderer）与 Word DOCX（最小 OOXML 包）。
//  两者都从同一份 Markdown 出发——预览里看到的就是文件里有的。
//  所属层：服务层（纯渲染，无状态）。
//

import Foundation
import UIKit

// MARK: - 文档块

/// 导出文档的语义块。
enum ExportBlock: Equatable {
  /// 文档标题（Markdown `#`）。
  case title(String)
  /// 标题下、首个小节前的元信息行（时间 / 参与者 / 时长）。
  case meta(String)
  /// 小节标题：level 1 = `##`，level 2 = `###` 及更深。
  case heading(level: Int, text: String)
  /// 列表项；checked 非 nil 表示任务清单（`- [x]` / `- [ ]`）。
  case bullet(text: String, checked: Bool?)
  /// 普通段落。
  case paragraph(String)
  /// Markdown 表格（首行为表头）。
  case table([[String]])
}

/// 行内片段：只识别 `**粗体**`，导出 Markdown 只会产生这一种强调。
struct ExportInlineRun: Equatable {
  let text: String
  let bold: Bool
}

enum ExportMarkdownParser {
  /// 逐行解析导出 Markdown（只覆盖 ExportFormatter 会产出的语法子集，外加纪要里可能出现的表格）。
  static func blocks(from markdown: String) -> [ExportBlock] {
    var blocks: [ExportBlock] = []
    var tableRows: [[String]] = []
    var seenHeading = false

    func flushTable() {
      if !tableRows.isEmpty { blocks.append(.table(tableRows)) }
      tableRows = []
    }

    for rawLine in markdown.components(separatedBy: .newlines) {
      let line = rawLine.trimmingCharacters(in: .whitespaces)
      if line.hasPrefix("|") {
        if !isTableSeparator(line) { tableRows.append(tableCells(line)) }
        continue
      }
      flushTable()
      guard !line.isEmpty else { continue }

      if let (level, text) = heading(line) {
        if level == 1 {
          blocks.append(.title(text))
        } else {
          seenHeading = true
          blocks.append(.heading(level: level == 2 ? 1 : 2, text: text))
        }
      } else if let item = bullet(line) {
        if !seenHeading, item.checked == nil, followsTitle(blocks.last) {
          blocks.append(.meta(item.text))
        } else {
          blocks.append(.bullet(text: item.text, checked: item.checked))
        }
      } else {
        blocks.append(.paragraph(line))
      }
    }
    flushTable()
    return blocks
  }

  /// 拆出 `**粗体**` 片段；未闭合的 `**` 按原文保留。
  static func inlineRuns(_ text: String) -> [ExportInlineRun] {
    let parts = text.components(separatedBy: "**")
    guard parts.count >= 3 else { return [ExportInlineRun(text: text, bold: false)] }
    var runs: [ExportInlineRun] = []
    // 奇数段落在一对 ** 之间；段数为偶数说明最后一个 ** 未闭合，把它拼回普通文本。
    let closedCount = parts.count % 2 == 1 ? parts.count : parts.count - 1
    for index in 0..<closedCount where !parts[index].isEmpty {
      runs.append(ExportInlineRun(text: parts[index], bold: index % 2 == 1))
    }
    if closedCount < parts.count {
      runs.append(ExportInlineRun(text: "**" + parts[closedCount], bold: false))
    }
    return runs
  }

  /// 去掉行内强调标记后的纯文本。
  static func plain(_ text: String) -> String {
    inlineRuns(text).map(\.text).joined()
  }

  /// 标题后紧跟的列表行视为元信息（时间 / 参与者 / 时长）。
  private static func followsTitle(_ block: ExportBlock?) -> Bool {
    switch block {
    case .title, .meta: true
    default: false
    }
  }

  private static func heading(_ line: String) -> (Int, String)? {
    let hashes = line.prefix { $0 == "#" }.count
    guard (1...6).contains(hashes) else { return nil }
    let rest = line.dropFirst(hashes)
    guard rest.first == " " else { return nil }
    let text = rest.trimmingCharacters(in: .whitespaces)
    return text.isEmpty ? nil : (hashes, text)
  }

  private static func bullet(_ line: String) -> (text: String, checked: Bool?)? {
    guard let marker = line.first, "-*•".contains(marker) else { return nil }
    let rest = line.dropFirst()
    guard rest.first == " " || marker == "•" else { return nil }
    var text = rest.trimmingCharacters(in: .whitespaces)
    var checked: Bool?
    if text.hasPrefix("[x] ") || text.hasPrefix("[X] ") {
      checked = true
      text = String(text.dropFirst(4))
    } else if text.hasPrefix("[ ] ") {
      checked = false
      text = String(text.dropFirst(4))
    }
    return (text, checked)
  }

  private static func isTableSeparator(_ line: String) -> Bool {
    line.range(of: #"^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$"#, options: .regularExpression) != nil
  }

  private static func tableCells(_ line: String) -> [String] {
    var body = line
    if body.hasPrefix("|") { body.removeFirst() }
    if body.hasSuffix("|"), !body.hasSuffix("\\|") { body.removeLast() }
    // 按未转义的 | 切分，再还原 \| 为 |。
    let placeholder = "\u{FFFF}"
    return body.replacingOccurrences(of: "\\|", with: placeholder)
      .components(separatedBy: "|")
      .map {
        $0.replacingOccurrences(of: placeholder, with: "|")
          .trimmingCharacters(in: .whitespaces)
      }
  }
}

// MARK: - PDF

/// A4 PDF 渲染：TextKit 1 逐页布局，系统字体自动回退到苹方，中文不缺字。
enum ExportPDFRenderer {
  /// A4（pt）与 18 mm 页边距，和桌面端打印页一致。
  static let pageSize = CGSize(width: 595.28, height: 841.89)
  static let margin: CGFloat = 51
  private static let footerHeight: CGFloat = 20

  private static let ink = UIColor(red: 0.11, green: 0.11, blue: 0.10, alpha: 1)
  private static let muted = UIColor(red: 0.43, green: 0.41, blue: 0.38, alpha: 1)

  /// 把 Markdown 排成 PDF 并写入 url。
  static func write(markdown: String, title: String, to url: URL) throws {
    let text = attributedText(for: ExportMarkdownParser.blocks(from: markdown))
    let storage = NSTextStorage(attributedString: text)
    let layout = NSLayoutManager()
    storage.addLayoutManager(layout)

    let contentSize = CGSize(
      width: pageSize.width - margin * 2,
      height: pageSize.height - margin * 2 - footerHeight
    )
    var containers: [NSTextContainer] = []
    // 逐页追加文本容器，直到全部字形都有归属；某页放不下任何字形时停止，避免死循环。
    repeat {
      let container = NSTextContainer(size: contentSize)
      container.lineFragmentPadding = 0
      layout.addTextContainer(container)
      containers.append(container)
      if layout.glyphRange(for: container).length == 0, containers.count > 1 {
        layout.removeTextContainer(at: containers.count - 1)
        containers.removeLast()
        break
      }
    } while NSMaxRange(layout.glyphRange(for: containers[containers.count - 1])) < layout.numberOfGlyphs

    let format = UIGraphicsPDFRendererFormat()
    format.documentInfo = [
      kCGPDFContextTitle as String: title,
      kCGPDFContextCreator as String: "MinuteFlow",
    ]
    let renderer = UIGraphicsPDFRenderer(bounds: CGRect(origin: .zero, size: pageSize), format: format)
    let footerAttributes: [NSAttributedString.Key: Any] = [
      .font: UIFont.monospacedDigitSystemFont(ofSize: 8.5, weight: .regular),
      .foregroundColor: muted,
    ]
    try renderer.writePDF(to: url) { context in
      for (index, container) in containers.enumerated() {
        context.beginPage()
        let range = layout.glyphRange(for: container)
        let origin = CGPoint(x: margin, y: margin)
        layout.drawBackground(forGlyphRange: range, at: origin)
        layout.drawGlyphs(forGlyphRange: range, at: origin)

        if containers.count > 1 {
          let footer = NSAttributedString(string: "\(index + 1) / \(containers.count)", attributes: footerAttributes)
          let size = footer.size()
          footer.draw(at: CGPoint(
            x: (pageSize.width - size.width) / 2,
            y: pageSize.height - margin + (footerHeight - size.height) / 2
          ))
        }
      }
    }
  }

  /// 块 → 带段落样式的富文本（标题、小节、悬挂缩进列表、表格行）。
  static func attributedText(for blocks: [ExportBlock]) -> NSAttributedString {
    let result = NSMutableAttributedString()

    func style(
      before: CGFloat = 0,
      after: CGFloat = 0,
      indent: CGFloat = 0,
      lineHeight: CGFloat = 1.35
    ) -> NSMutableParagraphStyle {
      let paragraph = NSMutableParagraphStyle()
      paragraph.paragraphSpacingBefore = before
      paragraph.paragraphSpacing = after
      paragraph.lineHeightMultiple = lineHeight
      paragraph.lineBreakMode = .byWordWrapping
      if indent > 0 {
        paragraph.headIndent = indent
        paragraph.tabStops = [NSTextTab(textAlignment: .left, location: indent)]
        paragraph.defaultTabInterval = indent
      }
      return paragraph
    }

    func append(_ text: String, font: UIFont, color: UIColor = ink, paragraph: NSParagraphStyle, prefix: String = "") {
      let bold = UIFont.systemFont(ofSize: font.pointSize, weight: .semibold)
      if !prefix.isEmpty {
        result.append(NSAttributedString(string: prefix, attributes: [
          .font: font, .foregroundColor: muted, .paragraphStyle: paragraph,
        ]))
      }
      for run in ExportMarkdownParser.inlineRuns(text) {
        result.append(NSAttributedString(string: run.text, attributes: [
          .font: run.bold ? bold : font, .foregroundColor: color, .paragraphStyle: paragraph,
        ]))
      }
      result.append(NSAttributedString(string: "\n", attributes: [.font: font, .paragraphStyle: paragraph]))
    }

    let body = UIFont.systemFont(ofSize: 10.5)
    for block in blocks {
      switch block {
      case .title(let text):
        append(text, font: .systemFont(ofSize: 22, weight: .bold), paragraph: style(after: 8, lineHeight: 1.15))
      case .meta(let text):
        append(text, font: .systemFont(ofSize: 9.5), color: muted, paragraph: style(after: 1, lineHeight: 1.2))
      case .heading(let level, let text):
        let size: CGFloat = level == 1 ? 14.5 : 12
        append(
          text,
          font: .systemFont(ofSize: size, weight: .semibold),
          paragraph: style(before: level == 1 ? 16 : 10, after: 5, lineHeight: 1.2)
        )
      case .bullet(let text, let checked):
        let marker = switch checked {
        case .some(true): "☑\t"
        case .some(false): "☐\t"
        case .none: "•\t"
        }
        append(text, font: body, paragraph: style(after: 3, indent: 14), prefix: marker)
      case .paragraph(let text):
        append(text, font: body, paragraph: style(after: 5))
      case .table(let rows):
        for (index, row) in rows.enumerated() {
          let line = row.joined(separator: "  ｜  ")
          append(
            index == 0 ? "**\(line)**" : line,
            font: .systemFont(ofSize: 9.5),
            paragraph: style(after: 2, lineHeight: 1.25)
          )
        }
        result.append(NSAttributedString(string: "\n", attributes: [.font: UIFont.systemFont(ofSize: 4)]))
      }
    }
    return result
  }
}

// MARK: - DOCX

/// 最小可用的 WordprocessingML 包：Word、Pages、WPS 与系统快速查看都能打开。
enum ExportDocxWriter {
  /// 把 Markdown 组装为 .docx 数据。
  static func document(markdown: String, title: String, createdAt: Date = .now) throws -> Data {
    let blocks = ExportMarkdownParser.blocks(from: markdown)
    let zip = ZipArchiveWriter(modified: createdAt)
    // [Content_Types].xml 放第一个条目：部分读取器按顺序探测包类型。
    try zip.addEntry(path: "[Content_Types].xml", text: contentTypes)
    try zip.addEntry(path: "_rels/.rels", text: packageRelationships)
    try zip.addEntry(path: "docProps/core.xml", text: coreProperties(title: title, createdAt: createdAt))
    try zip.addEntry(path: "word/_rels/document.xml.rels", text: documentRelationships)
    try zip.addEntry(path: "word/document.xml", text: documentXML(blocks))
    try zip.addEntry(path: "word/styles.xml", text: styles)
    try zip.addEntry(path: "word/numbering.xml", text: numbering)
    return try zip.finalize() ?? Data()
  }

  /// word/document.xml 正文。
  static func documentXML(_ blocks: [ExportBlock]) -> String {
    var body = ""
    for block in blocks {
      switch block {
      case .title(let text):
        body += paragraph(text, style: "Title")
      case .meta(let text):
        body += paragraph(text, style: "Meta")
      case .heading(let level, let text):
        body += paragraph(text, style: level == 1 ? "Heading1" : "Heading2")
      case .bullet(let text, let checked):
        let marker = switch checked {
        case .some(true): "☑ "
        case .some(false): "☐ "
        case .none: ""
        }
        body += paragraph(text, style: "ListParagraph", prefix: marker, bulleted: true)
      case .paragraph(let text):
        body += paragraph(text, style: nil)
      case .table(let rows):
        body += table(rows)
      }
    }
    // 表格不能紧贴 sectPr 结尾，Word 要求正文以段落收尾。
    if case .table = blocks.last { body += "<w:p/>" }
    if blocks.isEmpty { body += "<w:p/>" }

    return """
      <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <w:document xmlns:w="\(wordNamespace)" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">\
      <w:body>\(body)<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>\
      <w:pgMar w:top="1021" w:right="1021" w:bottom="1021" w:left="1021" w:header="567" w:footer="567" w:gutter="0"/>\
      </w:sectPr></w:body></w:document>
      """
  }

  /// XML 文本转义，并剔除 XML 1.0 不允许的控制字符（否则 Word 拒绝打开整份文档）。
  static func escape(_ text: String) -> String {
    var output = ""
    output.reserveCapacity(text.count)
    for scalar in text.unicodeScalars {
      switch scalar {
      case "&": output += "&amp;"
      case "<": output += "&lt;"
      case ">": output += "&gt;"
      case "\"": output += "&quot;"
      case "\t", "\n", "\r": output.unicodeScalars.append(scalar)
      default:
        let value = scalar.value
        let allowed = value >= 0x20 && !(0xD800...0xDFFF).contains(value) && value != 0xFFFE && value != 0xFFFF
        if allowed { output.unicodeScalars.append(scalar) }
      }
    }
    return output
  }

  // MARK: 片段

  private static let wordNamespace = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"

  private static func paragraph(_ text: String, style: String?, prefix: String = "", bulleted: Bool = false) -> String {
    var properties = ""
    if let style { properties += "<w:pStyle w:val=\"\(style)\"/>" }
    if bulleted { properties += "<w:numPr><w:ilvl w:val=\"0\"/><w:numId w:val=\"1\"/></w:numPr>" }
    let pPr = properties.isEmpty ? "" : "<w:pPr>\(properties)</w:pPr>"
    var runs = prefix.isEmpty ? "" : run(prefix, bold: false)
    for item in ExportMarkdownParser.inlineRuns(text) {
      runs += run(item.text, bold: item.bold)
    }
    return "<w:p>\(pPr)\(runs)</w:p>"
  }

  private static func run(_ text: String, bold: Bool) -> String {
    let rPr = bold ? "<w:rPr><w:b/><w:bCs/></w:rPr>" : ""
    let pieces = text.components(separatedBy: .newlines).map {
      "<w:t xml:space=\"preserve\">\(escape($0))</w:t>"
    }
    return "<w:r>\(rPr)\(pieces.joined(separator: "<w:br/>"))</w:r>"
  }

  private static func table(_ rows: [[String]]) -> String {
    let columns = max(1, rows.map(\.count).max() ?? 1)
    // 正文宽 = A4 宽 11906 − 左右边距各 1021 twips。
    let width = (11906 - 1021 * 2) / columns
    let grid = String(repeating: "<w:gridCol w:w=\"\(width)\"/>", count: columns)
    var xml = """
      <w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="5000" w:type="pct"/>\
      <w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/>\
      </w:tblPr><w:tblGrid>\(grid)</w:tblGrid>
      """
    for (index, row) in rows.enumerated() {
      let header = index == 0 ? "<w:trPr><w:tblHeader/></w:trPr>" : ""
      xml += "<w:tr>\(header)"
      for column in 0..<columns {
        let text = column < row.count ? row[column] : ""
        let cell = index == 0 ? "**\(text)**" : text
        xml += "<w:tc><w:tcPr><w:tcW w:w=\"\(width)\" w:type=\"dxa\"/></w:tcPr>\(paragraph(text.isEmpty ? "" : cell, style: nil))</w:tc>"
      }
      xml += "</w:tr>"
    }
    return xml + "</w:tbl>"
  }

  private static func coreProperties(title: String, createdAt: Date) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime]
    let stamp = formatter.string(from: createdAt)
    return """
      <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" \
      xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" \
      xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\
      <dc:title>\(escape(title))</dc:title><dc:creator>MinuteFlow</dc:creator>\
      <dcterms:created xsi:type="dcterms:W3CDTF">\(stamp)</dcterms:created>\
      <dcterms:modified xsi:type="dcterms:W3CDTF">\(stamp)</dcterms:modified>\
      </cp:coreProperties>
      """
  }

  // MARK: 固定部件

  private static let contentTypes = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\
    <Default Extension="xml" ContentType="application/xml"/>\
    <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>\
    <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>\
    <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>\
    <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>\
    </Types>
    """

  private static let packageRelationships = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\
    <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>\
    <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>\
    </Relationships>
    """

  private static let documentRelationships = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\
    <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>\
    <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>\
    </Relationships>
    """

  /// 样式表：默认字体中文回退苹方 / 微软雅黑，标题带 keepNext 避免孤立在页底。
  private static let styles = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\
    <w:docDefaults><w:rPrDefault><w:rPr>\
    <w:rFonts w:ascii="Helvetica Neue" w:hAnsi="Helvetica Neue" w:eastAsia="PingFang SC" w:cs="Arial"/>\
    <w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/>\
    </w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="80" w:line="320" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>\
    <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>\
    <w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/><w:unhideWhenUsed/></w:style>\
    <w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:uiPriority w:val="99"/><w:semiHidden/><w:unhideWhenUsed/>\
    <w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>\
    <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>\
    <w:pPr><w:keepNext/><w:spacing w:after="160"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="44"/><w:szCs w:val="44"/></w:rPr></w:style>\
    <w:style w:type="paragraph" w:styleId="Meta"><w:name w:val="Meta"/><w:basedOn w:val="Normal"/><w:qFormat/>\
    <w:pPr><w:spacing w:after="20"/></w:pPr><w:rPr><w:color w:val="6E6862"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr></w:style>\
    <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/>\
    <w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="320" w:after="100"/><w:outlineLvl w:val="0"/></w:pPr>\
    <w:rPr><w:b/><w:bCs/><w:sz w:val="29"/><w:szCs w:val="29"/></w:rPr></w:style>\
    <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:unhideWhenUsed/><w:qFormat/>\
    <w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="200" w:after="80"/><w:outlineLvl w:val="1"/></w:pPr>\
    <w:rPr><w:b/><w:bCs/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr></w:style>\
    <w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="34"/><w:qFormat/>\
    <w:pPr><w:spacing w:after="40"/><w:ind w:left="360" w:hanging="360"/></w:pPr></w:style>\
    <w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:uiPriority w:val="39"/>\
    <w:tblPr><w:tblBorders>\
    <w:top w:val="single" w:sz="4" w:space="0" w:color="D9D3CB"/><w:left w:val="single" w:sz="4" w:space="0" w:color="D9D3CB"/>\
    <w:bottom w:val="single" w:sz="4" w:space="0" w:color="D9D3CB"/><w:right w:val="single" w:sz="4" w:space="0" w:color="D9D3CB"/>\
    <w:insideH w:val="single" w:sz="4" w:space="0" w:color="D9D3CB"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="D9D3CB"/>\
    </w:tblBorders></w:tblPr></w:style>\
    </w:styles>
    """

  /// 单级圆点列表定义（numId 1）。
  private static let numbering = """
    <?xml version="1.0" encoding="UTF-8" standalone="yes"?>
    <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\
    <w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>\
    <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/>\
    <w:pPr><w:ind w:left="360" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>\
    <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>\
    </w:numbering>
    """
}
