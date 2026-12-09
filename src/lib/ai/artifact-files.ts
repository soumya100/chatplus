import { artifactSchema, type AIArtifact } from "./artifacts"

const xmlEscape = (value: string) => value
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&apos;")

const plain = (value: string) => value.replace(/^#{1,6}\s+/gm, "").replace(/\*\*([^*]+)\*\*/g, "$1")

// Minimal OOXML uses three fixed ZIP entries. The renderer writes only escaped
// text, with no external relationships, macros, executable code or HTML.
function zipStored(entries: Array<[string, string]>): Uint8Array {
  const encoder = new TextEncoder()
  const locals: Uint8Array[] = [], central: Uint8Array[] = []
  let offset = 0, directorySize = 0
  const crc32 = (bytes: Uint8Array) => {
    let crc = 0xffffffff
    for (const byte of bytes) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
    }
    return (crc ^ 0xffffffff) >>> 0
  }
  for (const [name, content] of entries) {
    const filename = encoder.encode(name), data = encoder.encode(content), crc = crc32(data)
    const local = new Uint8Array(30 + filename.length)
    const l = new DataView(local.buffer)
    l.setUint32(0, 0x04034b50, true); l.setUint16(4, 20, true)
    l.setUint16(12, 33, true)
    l.setUint32(14, crc, true); l.setUint32(18, data.length, true); l.setUint32(22, data.length, true)
    l.setUint16(26, filename.length, true); local.set(filename, 30)
    const header = new Uint8Array(46 + filename.length), c = new DataView(header.buffer)
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true)
    c.setUint16(14, 33, true)
    c.setUint32(16, crc, true); c.setUint32(20, data.length, true); c.setUint32(24, data.length, true)
    c.setUint16(28, filename.length, true); c.setUint32(42, offset, true); header.set(filename, 46)
    locals.push(local, data); central.push(header)
    offset += local.length + data.length; directorySize += header.length
  }
  const end = new Uint8Array(22), e = new DataView(end.buffer)
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, entries.length, true); e.setUint16(10, entries.length, true)
  e.setUint32(12, directorySize, true); e.setUint32(16, offset, true)
  const output = new Uint8Array(offset + directorySize + end.length)
  let position = 0
  for (const part of [...locals, ...central, end]) { output.set(part, position); position += part.length }
  return output
}

function wordParagraph(text: string, size = 22, bold = false): string {
  return '<w:p><w:pPr><w:spacing w:after="120"/></w:pPr><w:r><w:rPr>' +
    (bold ? "<w:b/>" : "") + '<w:sz w:val="' + size + '"/></w:rPr><w:t xml:space="preserve">' +
    xmlEscape(text) + "</w:t></w:r></w:p>"
}

function wordBody(markdown: string): string {
  const lines = markdown.split(/\r?\n/)
  const result: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (line.startsWith("|") && line.endsWith("|")) {
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim().startsWith("|") && lines[i].trim().endsWith("|")) {
        const cells = lines[i].trim().slice(1, -1).split("|").map(cell => plain(cell.trim()))
        if (!cells.every(cell => /^:?-{3,}:?$/.test(cell))) rows.push(cells)
        i++
      }
      i--
      if (rows.length && rows.every(row => row.length === rows[0].length) && rows[0].length <= 20) {
        result.push('<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>' +
          ["top", "left", "bottom", "right", "insideH", "insideV"].map(side => '<w:' + side + ' w:val="single" w:sz="4" w:color="D0D5DD"/>').join("") +
          '</w:tblBorders></w:tblPr>' + rows.map((row, rowIndex) => "<w:tr>" + row.map(cell =>
            '<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/>' + (rowIndex === 0 ? '<w:shd w:fill="E7EEF8"/>' : "") +
            "</w:tcPr>" + wordParagraph(cell, 20, rowIndex === 0) + "</w:tc>").join("") + "</w:tr>").join("") + "</w:tbl>")
      } else {
        result.push(...rows.map(row => wordParagraph(row.join(" | "))))
      }
      continue
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    if (heading) result.push(wordParagraph(plain(heading[2]), heading[1].length === 1 ? 32 : 26, true))
    else if (line) result.push(wordParagraph(plain(line).replace(/^[-*]\s+/, "• ")))
  }
  return result.join("")
}

function wordFile(artifact: AIArtifact): Uint8Array {
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
  return zipStored([
    ["[Content_Types].xml", xml + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'],
    ["_rels/.rels", xml + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'],
    ["word/document.xml", xml + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      wordParagraph(artifact.title, 40, true) + wordBody(artifact.markdown || "") +
      '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080"/></w:sectPr></w:body></w:document>'],
  ])
}

function csvCell(cell: string | number | boolean | null): string {
  let value = String(cell ?? "")
  // CSV spreadsheet applications may interpret user-supplied strings as formulas.
  if (typeof cell === "string" && /^[\s\uFEFF]*[=+\-@]|^[\t\r\n]/.test(value)) value = "'" + value
  return '"' + value.replace(/"/g, '""') + '"'
}

export async function buildLocalArtifact(input: AIArtifact): Promise<Blob> {
  const artifact = artifactSchema.parse(input)
  switch (artifact.format) {
    case "xlsx": {
      const XLSX = await import("xlsx")
      const workbook = XLSX.utils.book_new()
      const names = new Set<string>()
      for (const sheet of artifact.sheets || []) {
        const base = sheet.name.replace(/[\\/?*[\]:]/g, " ").trim().replace(/^'+|'+$/g, "").slice(0, 31) || "Sheet"
        let name = base, suffix = 2
        while (names.has(name.toLowerCase())) {
          const tail = " " + suffix++
          name = base.slice(0, 31 - tail.length) + tail
        }
        names.add(name.toLowerCase())
        const worksheet = XLSX.utils.aoa_to_sheet(sheet.rows)
        worksheet["!cols"] = sheet.rows[0].map((_, column) => ({
          wch: Math.max(12, Math.min(60, ...sheet.rows.map(row => String(row[column] ?? "").length + 2))),
        }))
        XLSX.utils.book_append_sheet(workbook, worksheet, name)
      }
      const bytes = new Uint8Array(XLSX.write(workbook, { bookType: "xlsx", type: "array", compression: true }))
      return new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" })
    }
    case "csv":
      return new Blob(["\uFEFF" + artifact.sheets![0].rows.map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n"], { type: "text/csv;charset=utf-8" })
    case "docx":
      return new Blob([new Uint8Array(wordFile(artifact))], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" })
    case "txt":
      return new Blob([artifact.title + "\n\n" + plain(artifact.markdown || "")], { type: "text/plain;charset=utf-8" })
    case "md":
      return new Blob(["# " + artifact.title + "\n\n" + artifact.markdown], { type: "text/markdown;charset=utf-8" })
    default:
      throw new Error("PDF documents use the authenticated PDF renderer.")
  }
}
