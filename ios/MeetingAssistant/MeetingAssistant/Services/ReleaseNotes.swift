//
//  ReleaseNotes.swift
//  MeetingAssistant
//
//  版本更新日志：读取 Resources/changelog.json（由 ios/MeetingAssistant/CHANGELOG.md
//  经 shared/changelog.mjs 解析生成），供设置页「更新日志」与升级后首次启动的提示使用。
//

import Foundation

struct ReleaseNoteSection: Codable, Hashable {
  let title: String
  let items: [String]
}

struct ReleaseNote: Codable, Hashable, Identifiable {
  let version: String
  let date: String?
  let sections: [ReleaseNoteSection]

  var id: String { version }
}

enum ReleaseNotes {
  static let all: [ReleaseNote] = {
    guard
      let url = Bundle.main.url(forResource: "changelog", withExtension: "json"),
      let data = try? Data(contentsOf: url),
      let decoded = try? JSONDecoder().decode([ReleaseNote].self, from: data)
    else { return [] }
    return decoded
  }()

  /// 当前 App 的营销版本号（CFBundleShortVersionString）。
  static var currentVersion: String {
    Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
  }

  /// 与当前版本对应的日志（版本号前缀匹配，如 1.1 ↔ 1.1.0）；找不到时取最新一条。
  static var current: ReleaseNote? {
    let version = currentVersion
    return all.first { $0.version == version || $0.version.hasPrefix(version + ".") } ?? all.first
  }
}
