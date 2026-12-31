/** 把 MinuteFlow 接进别的助手：要粘贴的命令，以及 Claude 桌面版的安装包（.mcpb）。 */
import JSZip from "jszip";

const quote = (value) => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

/** @param {string[]} launch 启动只读服务的命令：[程序, ...参数] */
export function assistantCommands(launch) {
  const command = launch.map(quote).join(" ");
  return {
    claudeCode: `claude mcp add --scope user minuteflow -- ${command}`,
    codex: `codex mcp add minuteflow -- ${command}`
  };
}

/** 安装包里只有一段启动脚本：程序始终用本机已装的 MinuteFlow，更新应用不用重装。 */
export async function buildClaudeExtension({ launch, version, icon }) {
  const zip = new JSZip();
  zip.file("manifest.json", JSON.stringify({
    manifest_version: "0.3",
    name: "minuteflow",
    display_name: "MinuteFlow",
    version,
    description: "只读查询本机的会议纪要、原话和行动项",
    author: { name: "MinuteFlow" },
    ...(icon ? { icon: "icon.png" } : {}),
    server: {
      type: "binary",
      entry_point: "server/minuteflow.sh",
      mcp_config: { command: "/bin/sh", args: ["${__dirname}/server/minuteflow.sh"], env: {} }
    },
    tools: [
      { name: "search_meetings", description: "按关键词、日期或参会人查找会议" },
      { name: "read_meeting", description: "读一场会议的纪要或原话" },
      { name: "list_action_items", description: "汇总多场会议的行动项" }
    ],
    compatibility: { platforms: ["darwin"] }
  }, null, 2));
  zip.file("server/minuteflow.sh", [
    "#!/bin/sh",
    `if [ ! -x ${quote(launch[0])} ]; then`,
    '  echo "MinuteFlow 不在原来的位置，请在 MinuteFlow 的设置里重新安装。" >&2',
    "  exit 1",
    "fi",
    `exec ${launch.map(quote).join(" ")}`,
    ""
  ].join("\n"), { unixPermissions: 0o755 });
  if (icon) zip.file("icon.png", icon);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", platform: "UNIX" });
}
