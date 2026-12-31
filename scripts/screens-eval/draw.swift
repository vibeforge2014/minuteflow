// 把 make.mjs 排好的图形画成 JPEG。只认五种图形：rect、line、circle、text、arrow；坐标原点在左上角。
import AppKit

struct Shape: Decodable {
  let kind: String
  let x: Double, y: Double
  let w: Double?, h: Double?, x2: Double?, y2: Double?
  let size: Double?, width: Double?
  let text: String?, color: String?, align: String?, font: String?
  let bold: Bool?, hollow: Bool?
}
struct Page: Decodable { let file: String; let width: Double; let height: Double; let shapes: [Shape] }

func color(_ hex: String?) -> NSColor {
  let value = Int(hex?.dropFirst() ?? "2b2725", radix: 16) ?? 0
  return NSColor(srgbRed: Double(value >> 16 & 255) / 255, green: Double(value >> 8 & 255) / 255, blue: Double(value & 255) / 255, alpha: 1)
}
func font(_ shape: Shape) -> NSFont {
  let size = shape.size ?? 26
  if let name = shape.font, let found = NSFont(name: name, size: size) { return found }
  return .systemFont(ofSize: size, weight: shape.bold == true ? .semibold : .regular)
}
func stroke(_ shape: Shape, from: NSPoint, to: NSPoint) {
  let path = NSBezierPath()
  path.lineWidth = shape.width ?? 2
  path.lineCapStyle = .round
  path.move(to: from); path.line(to: to)
  path.stroke()
}

let pages = try JSONDecoder().decode([Page].self, from: FileHandle.standardInput.readDataToEndOfFile())
for page in pages {
  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(page.width), pixelsHigh: Int(page.height), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
  NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
  let flip = { (y: Double) in page.height - y }
  for shape in page.shapes {
    color(shape.color).set()
    switch shape.kind {
    case "rect":
      NSBezierPath(roundedRect: NSRect(x: shape.x, y: flip(shape.y + (shape.h ?? 0)), width: shape.w ?? 0, height: shape.h ?? 0), xRadius: 6, yRadius: 6).fill()
    case "circle":
      let path = NSBezierPath(ovalIn: NSRect(x: shape.x, y: flip(shape.y + (shape.h ?? 0)), width: shape.w ?? 0, height: shape.h ?? 0))
      path.lineWidth = shape.width ?? 3
      if shape.hollow == true { path.stroke() } else { path.fill() }
    case "line", "arrow":
      let from = NSPoint(x: shape.x, y: flip(shape.y)), to = NSPoint(x: shape.x2 ?? shape.x, y: flip(shape.y2 ?? shape.y))
      stroke(shape, from: from, to: to)
      if shape.kind == "arrow" {
        let angle = atan2(to.y - from.y, to.x - from.x)
        for turn in [2.6, -2.6] { stroke(shape, from: to, to: NSPoint(x: to.x + 16 * cos(angle + turn), y: to.y + 16 * sin(angle + turn))) }
      }
    default:
      let attributes: [NSAttributedString.Key: Any] = [.font: font(shape), .foregroundColor: color(shape.color)]
      let text = (shape.text ?? "") as NSString
      let box = text.size(withAttributes: attributes)
      let left = shape.align == "center" ? shape.x - box.width / 2 : shape.x
      // y 是文字的垂直中线。
      text.draw(at: NSPoint(x: left, y: flip(shape.y) - box.height / 2), withAttributes: attributes)
    }
  }
  try rep.representation(using: .jpeg, properties: [.compressionFactor: 0.85])!.write(to: URL(fileURLWithPath: page.file))
}
