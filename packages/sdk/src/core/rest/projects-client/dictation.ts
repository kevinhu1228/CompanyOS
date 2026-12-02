import { backendApi } from "../../http/api-client";
import type { NativeFilePart } from "../../files/client";
import { unwrap } from "./shared";

/** Whether a workspace can dictate, and what a minute of audio costs. */
export interface DictationInfo {
  /** False on a server that serves no managed models (a self-host without Platinum). */
  available: boolean;
  /** Credits per minute of audio, billed per second. 1 credit = $0.01. */
  credits_per_minute: number;
  /** The longest clip a composer should record. */
  max_seconds: number;
  max_bytes: number;
}

/** The text of one dictated clip and what it cost. */
export interface DictationTranscript {
  /** The words heard, trimmed. Empty when the clip held no speech (still charged by its length). */
  text: string;
  /** The billed audio duration. */
  seconds: number;
  /** Credits charged for the clip. */
  credits: number;
}

/** The client that recorded a clip, for product analytics. */
export type DictationSurface = "web" | "desktop" | "mobile" | "other";

export interface TranscribeDictationOptions {
  surface?: DictationSurface;
  signal?: AbortSignal;
}

const EXTENSIONS: Array<[RegExp, string]> = [
  [/^audio\/webm\b/, "webm"],
  [/^audio\/(mp4|m4a|x-m4a|aac)\b/, "m4a"],
  [/^audio\/ogg\b/, "ogg"],
  [/^audio\/(wav|x-wav|wave)\b/, "wav"],
  [/^audio\/(mpeg|mp3)\b/, "mp3"],
];

/** The file name a clip of this MIME type is sent as (`dictation.webm` when unknown). */
export function dictationFileName(mime: string): string {
  const type = mime.trim().toLowerCase();
  const ext = EXTENSIONS.find(([pattern]) => pattern.test(type))?.[1] ?? "webm";
  return `dictation.${ext}`;
}

/** `GET /workspaces/:id/dictation`: availability, price and clip limits. */
export async function getDictationInfo(projectId: string): Promise<DictationInfo> {
  return unwrap(
    await backendApi.get<DictationInfo>(`/workspaces/${encodeURIComponent(projectId)}/dictation`, {
      showErrors: false,
    }),
  );
}

/**
 * A `Blob` of this realm, or an object that implements `Blob` without
 * extending it: Expo's `File` (`expo-file-system`), which `expo/fetch` reads.
 */
function isBlob(audio: Blob | NativeFilePart): audio is Blob {
  return audio instanceof Blob || typeof (audio as Partial<Blob>).arrayBuffer === "function";
}

/**
 * Transcribe one recorded clip (`POST /workspaces/:id/dictation`) and charge
 * the workspace credits for it. Takes a `Blob`: a browser `Blob` (web,
 * desktop) or, on Expo, the clip as an `expo-file-system` `File`. A device
 * file by `uri` is for a React Native host on the classic fetch only:
 * `expo/fetch` (Expo SDK 56+) refuses a uri part. A refusal throws `ApiError`
 * with the server's `code`: `insufficient_credits` (402), `budget_exceeded`
 * (402), `dictation_unavailable` / `dictation_busy` / `dictation_failed`
 * (503), `rate_limit_exceeded` (429), `unsupported_audio` (415),
 * `empty_audio` (400).
 */
export async function transcribeDictation(
  projectId: string,
  audio: Blob | NativeFilePart,
  options: TranscribeDictationOptions = {},
): Promise<DictationTranscript> {
  const form = new FormData();
  if (isBlob(audio)) {
    form.append("audio", audio, dictationFileName(audio.type));
  } else {
    // The classic React Native fetch streams a device file from its uri.
    form.append("audio", {
      uri: audio.uri,
      name: audio.name,
      type: audio.type || "audio/mp4",
    } as unknown as Blob);
  }
  if (options.surface) form.append("surface", options.surface);
  return unwrap(
    await backendApi.upload<DictationTranscript>(
      `/workspaces/${encodeURIComponent(projectId)}/dictation`,
      form,
      { signal: options.signal, timeout: 120_000, showErrors: false },
    ),
  );
}
