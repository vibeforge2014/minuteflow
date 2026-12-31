// 画面认字 helper（macOS）：用系统自带的 Vision 在本机识别图片里的文字，不联网、不需要任何权限。
//
// 常驻进程，标准输入逐行收 JSON，标准输出逐行回 JSON：
//   {"id":"1","op":"text","path":"/…/page.jpg"}
//     → {"id":"1","ok":true,"lines":[{"text":"…","x":0.1,"y":0.2,"w":0.3,"h":0.04}]}
//   {"id":"2","op":"warm"}      首次加载识别模型要几秒，打开收录时先做掉
//   {"id":"3","op":"convert","path":"/…/IMG.heic","out":"/…/photo.jpg","edge":1920}
//     → {"id":"3","ok":true,"width":1920,"height":1440}
// 坐标以左上角为原点，按图片宽高归一化到 0–1。标准输入关闭即退出。
import CoreGraphics
import CoreText
import Foundation
import ImageIO
import Vision

struct Request: Decodable {
  let id: String
  let op: String
  let path: String?
  let out: String?
  let edge: Int?
}

func reply(_ body: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: body) else { return }
  FileHandle.standardOutput.write(data + Data([0x0A]))
}

struct HelperError: Error { let message: String }

func loadImage(_ path: String) throws -> CGImage {
  guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
        let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
    throw HelperError(message: "unreadable_image")
  }
  return image
}

func recognize(_ image: CGImage) throws -> [[String: Any]] {
  let request = VNRecognizeTextRequest()
  request.recognitionLevel = .accurate
  request.recognitionLanguages = ["zh-Hans", "en-US"]
  request.usesLanguageCorrection = true
  try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
  return (request.results ?? []).compactMap { observation in
    guard let candidate = observation.topCandidates(1).first, candidate.confidence >= 0.3 else { return nil }
    let box = observation.boundingBox
    return [
      "text": candidate.string,
      "x": box.minX, "y": 1 - box.maxY, "w": box.width, "h": box.height
    ]
  }
}

/// 预热用的小图：真的有字，识别模型才会完整加载。
func warmImage() -> CGImage? {
  guard let context = CGContext(data: nil, width: 320, height: 80, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
  context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
  context.fill(CGRect(x: 0, y: 0, width: 320, height: 80))
  let font = CTFontCreateWithName("PingFangSC-Regular" as CFString, 32, nil)
  let text = NSAttributedString(string: "会议 Meeting 2026", attributes: [NSAttributedString.Key(kCTFontAttributeName as String): font])
  context.textPosition = CGPoint(x: 16, y: 28)
  CTLineDraw(CTLineCreateWithAttributedString(text), context)
  return context.makeImage()
}

/// 手机照片（HEIC）转成 JPEG，按拍摄方向摆正，顺带缩小。
func convert(_ path: String, to out: String, edge: Int) throws -> CGImage {
  guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil) else { throw HelperError(message: "unreadable_image") }
  let options: [CFString: Any] = [
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: edge
  ]
  guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
        let destination = CGImageDestinationCreateWithURL(URL(fileURLWithPath: out) as CFURL, "public.jpeg" as CFString, 1, nil) else {
    throw HelperError(message: "unreadable_image")
  }
  CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
  guard CGImageDestinationFinalize(destination) else { throw HelperError(message: "write_failed") }
  return image
}

while let line = readLine(strippingNewline: true) {
  guard let request = try? JSONDecoder().decode(Request.self, from: Data(line.utf8)) else { continue }
  autoreleasepool {
    do {
      switch request.op {
      case "warm":
        if let image = warmImage() { _ = try recognize(image) }
        reply(["id": request.id, "ok": true])
      case "text":
        reply(["id": request.id, "ok": true, "lines": try recognize(try loadImage(request.path ?? ""))])
      case "convert":
        let image = try convert(request.path ?? "", to: request.out ?? "", edge: request.edge ?? 1920)
        reply(["id": request.id, "ok": true, "width": image.width, "height": image.height])
      default:
        throw HelperError(message: "unknown_op")
      }
    } catch let error as HelperError {
      reply(["id": request.id, "ok": false, "error": error.message])
    } catch {
      reply(["id": request.id, "ok": false, "error": error.localizedDescription])
    }
  }
}
