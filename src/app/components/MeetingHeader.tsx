/**
 * 会议文档标题栏：会议主题（就地编辑）、收藏、保存状态、回放、导出与「会议操作」菜单。
 * 双栏转写工作区下额外提供会议库入口与主题编辑按钮。
 */
import { useRef, type RefObject } from "react";
import {
  ArrowClockwise,
  Image as ImageIcon,
  ChatTeardropText,
  CloudCheck,
  DotsThree,
  Export,
  Eye,
  FolderOpen,
  NotePencil,
  PencilSimple,
  PlayCircle,
  SidebarSimple,
  Star,
  Trash
} from "@phosphor-icons/react";
import type { Meeting } from "../../types";
import type { WorkspaceStage } from "../../lib/workspace";

type Props = {
  meeting: Meeting;
  stage: WorkspaceStage | null;
  splitWorkspace: boolean;
  saving: boolean;
  libraryOpen: boolean;
  libraryButtonRef: RefObject<HTMLButtonElement | null>;
  onToggleLibrary: () => void;
  playerAvailable: boolean;
  playerOpen: boolean;
  onTogglePlayer: () => void;
  showNotesButton: boolean;
  onOpenNotes: () => void;
  exportOpen: boolean;
  onOpenExport: () => void;
  moreOpen: boolean;
  onToggleMore: () => void;
  onCloseMore: () => void;
  rightPanelOpen: boolean;
  onToggleRightPanel: () => void;
  onTitleChange: (title: string) => void;
  onToggleFavorite: () => void;
  onOpenRecordingFolder: () => Promise<void>;
  onAddPhotos: () => void;
  /** 有画面时才有：挑几页让模型看图。 */
  onReadPages?: () => void;
  onContinueRecording?: () => void;
  onRetranscribe?: () => void;
  onDelete: () => void;
};

export function MeetingHeader(props: Props) {
  const { meeting, splitWorkspace, saving } = props;
  const titleRef = useRef<HTMLInputElement>(null);
  const runAndClose = (action: () => void) => () => {
    props.onCloseMore();
    action();
  };

  return (
    <header className={`document-header document-header--${splitWorkspace ? "live" : props.stage}`}>
      <div className="document-header__title">
        {splitWorkspace && (
          <button
            ref={props.libraryButtonRef}
            className="icon-button live-library-trigger"
            aria-label="会议库"
            aria-expanded={props.libraryOpen}
            aria-controls="meeting-library"
            title="会议库"
            onClick={props.onToggleLibrary}
          >
            <SidebarSimple size={19} />
          </button>
        )}
        <div className="document-header__heading">
          <div className="document-header__topic">
            <input
              key={meeting.id}
              ref={titleRef}
              aria-label="会议主题"
              placeholder="输入会议主题"
              title={meeting.title}
              value={meeting.title}
              onChange={(event) => props.onTitleChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur();
              }}
            />
            {splitWorkspace && (
              <button
                className="icon-button"
                aria-label="修改会议主题"
                title="修改会议主题，用于生成纪要"
                onClick={() => {
                  titleRef.current?.focus();
                  titleRef.current?.select();
                }}
              >
                <PencilSimple size={15} />
              </button>
            )}
          </div>
        </div>
        <button
          className={`icon-button ${meeting.favorite ? "is-active" : ""}`}
          aria-label={meeting.favorite ? "取消收藏" : "收藏"}
          aria-pressed={meeting.favorite}
          title={meeting.favorite ? "取消收藏" : "收藏，固定在会议库顶部"}
          onClick={props.onToggleFavorite}
        >
          <Star size={18} weight={meeting.favorite ? "fill" : "regular"} />
        </button>
      </div>
      <div className="document-header__actions">
        <span className="save-state" title={splitWorkspace ? (saving ? "正在保存" : "已保存到本机") : undefined}>
          <span className="save-state__content content-status-enter" key={saving ? "saving" : "saved"}>
            {saving ? <ArrowClockwise size={16} className="spin" /> : <CloudCheck size={17} />}
            <span className={splitWorkspace ? "sr-only" : undefined}>{saving ? "正在保存" : "已保存到本机"}</span>
          </span>
        </span>
        {props.playerAvailable && (
          <button
            className={`button button--secondary button--small playback-trigger ${props.playerOpen ? "is-active" : ""}`}
            aria-pressed={props.playerOpen}
            title={props.playerOpen ? "收起录音回放" : "展开录音回放"}
            onClick={props.onTogglePlayer}
          >
            <PlayCircle size={16} weight={props.playerOpen ? "fill" : "regular"} />回放
          </button>
        )}
        {props.showNotesButton && (
          <button className="icon-button import-notes-trigger" aria-label="打开笔记" title="打开笔记" onClick={props.onOpenNotes}>
            <NotePencil size={18} />
          </button>
        )}
        <div className="export-wrap">
          {/* 打开导出对话框本身免费：具体格式在对话框里逐项过授权守卫。 */}
          <button
            className={`button button--small ${splitWorkspace ? "button--secondary" : "button--primary"}`}
            aria-expanded={props.exportOpen}
            aria-haspopup="dialog"
            onClick={props.onOpenExport}
          >
            <Export size={16} /> 导出
          </button>
        </div>
        <div className="export-wrap">
          <button
            className="icon-button icon-button--labeled"
            aria-label="更多会议操作"
            aria-expanded={props.moreOpen}
            title="会议文件、收藏与删除"
            onClick={props.onToggleMore}
          >
            <DotsThree size={20} weight="bold" />
            <span>会议操作</span>
          </button>
          {props.moreOpen && (
            <div className="more-menu" role="menu" aria-label="更多会议操作">
              <button role="menuitem" onClick={async () => {
                await props.onOpenRecordingFolder();
                props.onCloseMore();
              }}>
                <FolderOpen size={16} />打开录音文件夹
              </button>
              <button role="menuitem" onClick={runAndClose(props.onToggleFavorite)}>
                <Star size={16} weight={meeting.favorite ? "fill" : "regular"} />
                {meeting.favorite ? "取消收藏" : "添加到收藏"}
              </button>
              <button role="menuitem" onClick={runAndClose(props.onAddPhotos)}>
                <ImageIcon size={16} />添加图片
              </button>
              {props.onReadPages && (
                <button role="menuitem" onClick={runAndClose(props.onReadPages)}>
                  <Eye size={16} />让模型看图
                </button>
              )}
              {props.onContinueRecording && (
                <button role="menuitem" onClick={runAndClose(props.onContinueRecording)}>
                  <PlayCircle size={16} />继续录音
                </button>
              )}
              {props.onRetranscribe && (
                <button role="menuitem" onClick={runAndClose(props.onRetranscribe)}>
                  <ArrowClockwise size={16} />重新转录
                </button>
              )}
              <button role="menuitem" className="is-danger" onClick={runAndClose(props.onDelete)}>
                <Trash size={16} />移到最近删除
              </button>
            </div>
          )}
        </div>
        {!splitWorkspace && (
          <button
            className={`icon-button ${props.rightPanelOpen ? "is-active" : ""}`}
            aria-label={props.rightPanelOpen ? "关闭 AI 问答侧栏" : "打开 AI 问答侧栏"}
            aria-pressed={props.rightPanelOpen}
            title={props.rightPanelOpen ? "关闭 AI 问答侧栏" : "围绕这场会议向 AI 提问"}
            onClick={props.onToggleRightPanel}
          >
            <ChatTeardropText size={19} />
          </button>
        )}
      </div>
    </header>
  );
}
