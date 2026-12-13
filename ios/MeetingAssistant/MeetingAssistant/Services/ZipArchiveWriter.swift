//
//  ZipArchiveWriter.swift
//  MeetingAssistant
//
//  极简 ZIP 写入器：只存储（method 0，不压缩）+ CRC32，供 DOCX 打包与「完整备份包」共用。
//  iOS 没有公开的 zip API，又不想引入第三方依赖；导出物要么是很小的 XML，
//  要么是本身已压缩的音频，存储模式足够且所有解压工具都认识。
//  所属层：服务层（纯 Foundation，无 UI 依赖）。
//

import Foundation

// MARK: - CRC32

/// IEEE 802.3 CRC32（ZIP 使用的多项式 0xEDB88320），支持分块流式累加。
struct CRC32 {
  private static let table: [UInt32] = (0..<256).map { index -> UInt32 in
    var value = UInt32(index)
    for _ in 0..<8 {
      value = value & 1 == 1 ? 0xEDB8_8320 ^ (value >> 1) : value >> 1
    }
    return value
  }

  private var state: UInt32 = 0xFFFF_FFFF

  /// 追加一段数据。
  mutating func update(_ data: Data) {
    var crc = state
    data.withUnsafeBytes { buffer in
      for byte in buffer {
        crc = Self.table[Int((crc ^ UInt32(byte)) & 0xFF)] ^ (crc >> 8)
      }
    }
    state = crc
  }

  /// 当前校验值。
  var value: UInt32 { state ^ 0xFFFF_FFFF }

  /// 一次性计算整段数据的 CRC32。
  static func checksum(_ data: Data) -> UInt32 {
    var crc = CRC32()
    crc.update(data)
    return crc.value
  }
}

// MARK: - 写入器

/// ZIP 写入错误。
enum ZipArchiveError: LocalizedError {
  case invalidEntryPath(String)
  case entryTooLarge(String)
  case tooManyEntries
  case finalized

  var errorDescription: String? {
    switch self {
    case .invalidEntryPath(let path): "压缩包条目路径无效：\(path)"
    case .entryTooLarge(let path): "文件过大，无法打包：\(path)"
    case .tooManyEntries: "压缩包内文件过多"
    case .finalized: "压缩包已写完"
    }
  }
}

/// 存储模式 ZIP 写入器：可写入内存（DOCX）或流式写入磁盘文件（含大音频的备份包）。
///
/// 用法：`addEntry` / `addFile` 若干次，最后 `finalize()` 写中央目录。
/// 不支持 ZIP64：单个条目与整个包都需小于 4 GB。
final class ZipArchiveWriter {
  private struct CentralRecord {
    let name: Data
    let crc: UInt32
    let size: UInt32
    let offset: UInt32
    let time: UInt16
    let date: UInt16
  }

  private enum Sink {
    case memory
    case file(FileHandle)
  }

  /// 通用标志位 bit 11：文件名按 UTF-8 编码（中文文件名必须）。
  private static let utf8Flag: UInt16 = 0x0800
  private static let version: UInt16 = 20
  private static let chunkSize = 1 << 20

  private let sink: Sink
  private var buffer = Data()
  private var offset: UInt64 = 0
  private var records: [CentralRecord] = []
  private var isFinalized = false
  private let modified: Date

  /// 写入内存；`finalize()` 返回完整压缩包数据。
  init(modified: Date = .now) {
    sink = .memory
    self.modified = modified
  }

  /// 流式写入磁盘文件（已存在则覆盖）。
  init(url: URL, modified: Date = .now) throws {
    if FileManager.default.fileExists(atPath: url.path) {
      try FileManager.default.removeItem(at: url)
    }
    guard FileManager.default.createFile(atPath: url.path, contents: nil) else {
      throw CocoaError(.fileWriteUnknown)
    }
    sink = .file(try FileHandle(forWritingTo: url))
    self.modified = modified
  }

  deinit {
    if case .file(let handle) = sink { try? handle.close() }
  }

  /// 添加内存数据条目。
  func addEntry(path: String, data: Data) throws {
    var crc = CRC32()
    crc.update(data)
    try writeEntry(path: path, crc: crc.value, size: UInt64(data.count)) {
      try write(data)
    }
  }

  /// 添加 UTF-8 文本条目。
  func addEntry(path: String, text: String) throws {
    try addEntry(path: path, data: Data(text.utf8))
  }

  /// 从磁盘文件添加条目：先流式算 CRC，再分块拷贝，不把大文件整个读进内存。
  func addFile(path: String, contentsOf url: URL) throws {
    let size = try (FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?
      .uint64Value ?? 0
    var crc = CRC32()
    try forEachChunk(of: url) { crc.update($0) }
    try writeEntry(path: path, crc: crc.value, size: size) {
      try forEachChunk(of: url) { try write($0) }
    }
  }

  /// 写中央目录与结尾记录。内存模式返回压缩包数据，文件模式返回 nil。
  @discardableResult
  func finalize() throws -> Data? {
    guard !isFinalized else { throw ZipArchiveError.finalized }
    guard records.count <= Int(UInt16.max) else { throw ZipArchiveError.tooManyEntries }
    let directoryOffset = offset
    for record in records {
      var header = Data()
      header.appendLE(UInt32(0x0201_4B50))
      header.appendLE(Self.version)  // version made by
      header.appendLE(Self.version)  // version needed
      header.appendLE(Self.utf8Flag)
      header.appendLE(UInt16(0))  // method: stored
      header.appendLE(record.time)
      header.appendLE(record.date)
      header.appendLE(record.crc)
      header.appendLE(record.size)  // compressed
      header.appendLE(record.size)  // uncompressed
      header.appendLE(UInt16(record.name.count))
      header.appendLE(UInt16(0))  // extra
      header.appendLE(UInt16(0))  // comment
      header.appendLE(UInt16(0))  // disk
      header.appendLE(UInt16(0))  // internal attributes
      header.appendLE(UInt32(0))  // external attributes
      header.appendLE(record.offset)
      header.append(record.name)
      try write(header)
    }
    let directorySize = offset - directoryOffset
    guard offset <= UInt64(UInt32.max) else { throw ZipArchiveError.entryTooLarge("archive") }
    var end = Data()
    end.appendLE(UInt32(0x0605_4B50))
    end.appendLE(UInt16(0))
    end.appendLE(UInt16(0))
    end.appendLE(UInt16(records.count))
    end.appendLE(UInt16(records.count))
    end.appendLE(UInt32(directorySize))
    end.appendLE(UInt32(directoryOffset))
    end.appendLE(UInt16(0))
    try write(end)
    isFinalized = true

    switch sink {
    case .memory:
      return buffer
    case .file(let handle):
      try handle.synchronize()
      try handle.close()
      return nil
    }
  }

  // MARK: - 私有

  private func writeEntry(path: String, crc: UInt32, size: UInt64, body: () throws -> Void) throws {
    guard !isFinalized else { throw ZipArchiveError.finalized }
    let components = path.split(separator: "/", omittingEmptySubsequences: false)
    guard !path.isEmpty, !path.hasPrefix("/"), !path.contains("\\"),
      !components.contains(where: { $0.isEmpty || $0 == ".." || $0 == "." })
    else { throw ZipArchiveError.invalidEntryPath(path) }
    guard size < UInt64(UInt32.max), offset < UInt64(UInt32.max) else {
      throw ZipArchiveError.entryTooLarge(path)
    }
    let name = Data(path.utf8)
    let (time, date) = Self.dosTimestamp(modified)
    let record = CentralRecord(
      name: name,
      crc: crc,
      size: UInt32(size),
      offset: UInt32(offset),
      time: time,
      date: date
    )
    var header = Data()
    header.appendLE(UInt32(0x0403_4B50))
    header.appendLE(Self.version)
    header.appendLE(Self.utf8Flag)
    header.appendLE(UInt16(0))
    header.appendLE(time)
    header.appendLE(date)
    header.appendLE(crc)
    header.appendLE(UInt32(size))
    header.appendLE(UInt32(size))
    header.appendLE(UInt16(name.count))
    header.appendLE(UInt16(0))
    header.append(name)
    try write(header)
    let start = offset
    try body()
    // 文件在 CRC 与拷贝两趟之间被改动时，头里的长度就不再可信：宁可失败也不产出坏包。
    guard offset - start == size else { throw CocoaError(.fileReadCorruptFile) }
    records.append(record)
  }

  private func write(_ data: Data) throws {
    switch sink {
    case .memory: buffer.append(data)
    case .file(let handle): try handle.write(contentsOf: data)
    }
    offset += UInt64(data.count)
  }

  private func forEachChunk(of url: URL, _ body: (Data) throws -> Void) throws {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    while true {
      let chunk = try autoreleasepool { try handle.read(upToCount: Self.chunkSize) }
      guard let chunk, !chunk.isEmpty else { break }
      try body(chunk)
    }
  }

  /// Date → MS-DOS 时间/日期（本地时区，2 秒精度，年份下限 1980）。
  private static func dosTimestamp(_ date: Date) -> (UInt16, UInt16) {
    let parts = Calendar(identifier: .gregorian).dateComponents(
      [.year, .month, .day, .hour, .minute, .second],
      from: date
    )
    let year = max(1980, min(2107, parts.year ?? 1980))
    let time = UInt16((parts.hour ?? 0) << 11 | (parts.minute ?? 0) << 5 | (parts.second ?? 0) / 2)
    let day = UInt16((year - 1980) << 9 | (parts.month ?? 1) << 5 | (parts.day ?? 1))
    return (time, day)
  }
}

extension Data {
  /// 以小端序追加定长整数（ZIP / OOXML 二进制头使用）。
  fileprivate mutating func appendLE<T: FixedWidthInteger>(_ value: T) {
    var little = value.littleEndian
    Swift.withUnsafeBytes(of: &little) { append(contentsOf: $0) }
  }
}
