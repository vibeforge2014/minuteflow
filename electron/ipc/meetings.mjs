/** meetings:* 与 topics:* IPC 通道。由 ipc/index.mjs 统一注册，全部经 trustedHandle 校验发送方。 */
import {
  assignMeetingTopic,
  createMeeting,
  createTopic,
  deleteTopic,
  listMeetings,
  listTopics,
  loadMeeting,
  loadPreviousTopicMeeting,
  restoreMeeting,
  saveMeeting,
  softDeleteMeeting,
  updateTopic
} from "../database.mjs";
import { openItemsOf } from "../../shared/carried-over.mjs";
import { trustedHandle } from "../app/guards.mjs";
import { cancelPostMeetingRefine } from "../app/post-meeting-refine.mjs";

export function registerMeetingsIpc() {
  // meetings:list — 按关键词搜索/列出会议（可选包含回收站项），会议库列表页调用。
  trustedHandle("meetings:list", (_event, query, includeDeleted) => listMeetings(query, includeDeleted));

  // meetings:get — 读取单场会议完整数据，会议详情页与文档编辑器调用。
  trustedHandle("meetings:get", (_event, id) => loadMeeting(id));

  // meetings:create — 新建会议（草稿），新建会议入口调用。
  trustedHandle("meetings:create", (_event, input) => createMeeting(input));

  // meetings:save — 保存整场会议（含转录/纪要/笔记），编辑器与各后台流程调用。
  // 渲染层提交的是内存快照：允许它删掉自己见过的旧段落，但保护快照生成之后
  // 由后台导入/录音写入的新段落，避免并发写入把逐字稿回滚。
  trustedHandle("meetings:save", (_event, meeting) => saveMeeting(meeting, { preserveNewerSegments: true }));

  // meetings:delete — 软删除（移入回收站），会议库右键/删除操作调用。
  trustedHandle("meetings:delete", (_event, id) => {
    cancelPostMeetingRefine(id);
    return softDeleteMeeting(id);
  });

  // meetings:restore — 从回收站恢复会议。
  trustedHandle("meetings:restore", (_event, id) => restoreMeeting(id));

  // meetings:set-topic — 原子修改会议所属主题（拖拽归类或移出主题）。
  trustedHandle("meetings:set-topic", (_event, meetingId, topicId) => assignMeetingTopic(meetingId, topicId));

  // meetings:open-items — 同主题上一场没做完的行动项和没结论的问题，供议程一键加入；只读本机数据。
  trustedHandle("meetings:open-items", (_event, id) => {
    const previous = loadPreviousTopicMeeting(id);
    const items = openItemsOf(previous);
    return items.length ? { from: { id: previous.id, title: previous.title, scheduledAt: previous.scheduledAt }, items } : null;
  });

  // topics:* — 左侧会议主题（文件夹）的列举、创建、重命名/改色与删除。
  trustedHandle("topics:list", () => listTopics());
  trustedHandle("topics:create", (_event, input) => createTopic(input));
  trustedHandle("topics:update", (_event, id, input) => updateTopic(id, input));
  trustedHandle("topics:delete", (_event, id) => deleteTopic(id));
}
