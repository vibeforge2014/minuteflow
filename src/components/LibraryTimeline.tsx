/** Local desktop preview of the date-indexed meeting library. */
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { CaretLeft, CaretRight, Star, X } from "@phosphor-icons/react";
import type { Meeting } from "../types";
import { formatDuration } from "../lib/format";

const weekdays = ["一", "二", "三", "四", "五", "六", "日"];
const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

function dateKey(date: Date) {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function startOfWeek(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - (date.getDay() + 6) % 7);
}

function weekDays(start: Date) {
  return weekdays.map((weekday, index) => ({
    weekday,
    date: new Date(start.getFullYear(), start.getMonth(), start.getDate() + index)
  }));
}

export function TimelineMeetingMeta({ meeting, showDate }: { meeting: Meeting; showDate: boolean }) {
  const date = new Date(meeting.scheduledAt);
  return (
    <>
      <time dateTime={meeting.scheduledAt}>
        {showDate && `${date.getMonth() + 1}月${date.getDate()}日 · `}
        {timeFormat.format(date)}
      </time>
      {meeting.status === "recording" ? <strong>进行中</strong> : meeting.durationSeconds > 0 && (
        <span className="library-timeline-duration">{formatDuration(meeting.durationSeconds)}</span>
      )}
    </>
  );
}

interface LibraryTimelineProps {
  meetings: Meeting[];
  selectedId: string | null;
  renderMeeting: (meeting: Meeting, showDate?: boolean) => ReactNode;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
}

export function LibraryTimeline({ meetings, selectedId, renderMeeting, onKeyDown }: LibraryTimelineProps) {
  const { days, weeks, favorites } = useMemo(() => {
    const days = new Map<string, { date: Date; meetings: Meeting[] }>();
    const weeks = new Map<string, Date>();
    const favorites = meetings.filter((meeting) => meeting.favorite);
    const chronological = [...meetings].sort((a, b) => Date.parse(b.scheduledAt) - Date.parse(a.scheduledAt));
    for (const meeting of chronological) {
      const date = new Date(meeting.scheduledAt);
      const key = dateKey(date);
      const day = days.get(key) ?? { date, meetings: [] };
      day.meetings.push(meeting);
      days.set(key, day);
      const monday = startOfWeek(date);
      weeks.set(dateKey(monday), monday);
    }
    return { days, weeks: [...weeks.values()], favorites };
  }, [meetings]);
  const [viewWeek, setViewWeek] = useState<string>();
  const [filterDate, setFilterDate] = useState<string>();
  const calendarRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const currentMeeting = meetings.find((meeting) => meeting.id === selectedId);
  const selectedDate = currentMeeting ? new Date(currentMeeting.scheduledAt) : undefined;
  const defaultWeek = selectedDate && dateKey(startOfWeek(selectedDate));
  const weekIndex = Math.max(0, weeks.findIndex((week) => dateKey(week) === (viewWeek ?? defaultWeek)));
  const week = weeks[weekIndex];
  const dates = week ? weekDays(week) : [];
  const activeFilter = filterDate && days.has(filterDate) ? filterDate : undefined;
  const highlightedDay = activeFilter ?? (selectedDate && dateKey(selectedDate));
  const highlightedIndex = dates.findIndex(({ date }) => dateKey(date) === highlightedDay);
  const filteredDay = activeFilter ? days.get(activeFilter) : undefined;
  const visibleDays = filteredDay ? [filteredDay] : [...days.values()];
  const firstDate = dates[0]?.date;
  const lastDate = dates[dates.length - 1]?.date;

  useLayoutEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [activeFilter]);

  function changeWeek(offset: number) {
    const next = weeks[weekIndex + offset];
    if (!next) return;
    setViewWeek(dateKey(next));
    setFilterDate(undefined);
  }

  return (
    <>
      {firstDate && lastDate && (
        <section className="library-calendar" ref={calendarRef} aria-label="按日期筛选会议">
          <div className="library-calendar__header">
            <h2>
              {firstDate.getMonth() !== lastDate.getMonth() && `${firstDate.getMonth() + 1}–`}
              {lastDate.getMonth() + 1}月
              <small>{lastDate.getFullYear()}</small>
            </h2>
            <div className="library-calendar__navigation">
              <button type="button" aria-label="上一个有会议的星期" title="上一个有会议的星期" disabled={weekIndex >= weeks.length - 1} onClick={() => changeWeek(1)}>
                <CaretLeft size={13} weight="bold" />
              </button>
              <button type="button" aria-label="下一个有会议的星期" title="下一个有会议的星期" disabled={weekIndex === 0} onClick={() => changeWeek(-1)}>
                <CaretRight size={13} weight="bold" />
              </button>
            </div>
          </div>
          <div className="library-calendar__days">
            <span
              className="library-calendar__cursor"
              data-visible={highlightedIndex >= 0}
              data-filtered={Boolean(activeFilter)}
              style={{ transform: `translateX(${Math.max(0, highlightedIndex) * 100}%)` }}
              aria-hidden="true"
            />
            {dates.map(({ date, weekday }) => {
              const key = dateKey(date);
              const count = days.get(key)?.meetings.length ?? 0;
              return (
                <button
                  key={key}
                  type="button"
                  className="library-calendar__day"
                  data-highlighted={key === highlightedDay}
                  disabled={!count}
                  aria-label={`${date.getMonth() + 1}月${date.getDate()}日，${count} 场会议`}
                  aria-pressed={activeFilter === key}
                  onClick={() => setFilterDate(activeFilter === key ? undefined : key)}
                >
                  <span>{weekday}</span>
                  <b>{date.getDate()}</b>
                  <span className="library-calendar__marks" aria-hidden="true">
                    {Array.from({ length: Math.min(count, 3) }, (_, index) => <i key={index} />)}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}
      {activeFilter && (
        <button className="library-calendar__clear" type="button" onClick={() => {
          calendarRef.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus();
          setFilterDate(undefined);
        }}>
          <X size={12} weight="bold" /> 清除日期筛选
        </button>
      )}
      <div className="meeting-groups library-timeline" ref={listRef} onKeyDown={onKeyDown}>
        {!activeFilter && favorites.length > 0 && (
          <section className="meeting-group meeting-group--favorites library-timeline__favorites">
            <h2><Star size={12} weight="fill" /> 收藏</h2>
            {favorites.map((meeting) => renderMeeting(meeting, true))}
          </section>
        )}
        {visibleDays.map(({ date, meetings: dayMeetings }) => {
          const visible = activeFilter ? dayMeetings : dayMeetings.filter((meeting) => !meeting.favorite);
          if (!visible.length) return null;
          return (
            <section key={dateKey(date)} className="library-timeline__day" data-current={visible.some((meeting) => meeting.id === selectedId)}>
              <h2 aria-label={`${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`}>
                <span>{date.getDate()}</span>
                <small>{date.getMonth() + 1}月</small>
              </h2>
              <div className="library-timeline__cards">
                {visible.map((meeting) => renderMeeting(meeting))}
              </div>
            </section>
          );
        })}
      </div>
    </>
  );
}
