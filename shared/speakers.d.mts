import type { Meeting, MeetingSummary, TranscriptSegment } from "../src/types";

export interface SpeakerLabel { speakerId: string; speakerName: string }
export interface SpeakerPerson { id: string; name: string }

export const UNSURE_SPEAKER: Readonly<SpeakerLabel>;
export function isUnsureSpeaker(item: { speakerId?: string } | null | undefined): boolean;
export function isNamedSpeaker(name: unknown): boolean;
export function syncOwners(summary: MeetingSummary, transcript: TranscriptSegment[]): MeetingSummary;
export function renameSpeakerInMeeting(meeting: Meeting, speakerId: string, name: string): Meeting;
export function followLiveNames(transcript: TranscriptSegment[], people: SpeakerPerson[]): TranscriptSegment[];
export function mergeSpeakersInMeeting(meeting: Meeting, sourceId: string, target: SpeakerLabel): Meeting;
export function pickSpeaker(meeting: Meeting, segmentId: string, person: SpeakerLabel): Meeting;
export function speakersNear(transcript: TranscriptSegment[], atMs: number): SpeakerPerson[];
