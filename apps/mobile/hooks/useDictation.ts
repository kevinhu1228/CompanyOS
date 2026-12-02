/**
 * useDictation — the composer's voice input, transcribed by Kortix.
 *
 * - `start()` asks for the microphone once, then records an m4a clip
 *   (expo-audio). The waveform reads the recorder's metering on a timer into a
 *   shared value, so the composer never re-renders per sample.
 * - The clip is recorded straight into the document directory and kept until
 *   its words are in the composer (`lib/session/dictation-clips.ts`).
 * - `finish()` stops, uploads the clip as an Expo `File` (`transcribeDictation`,
 *   billed 1 credit per minute from the workspace credits), writes the text after what was
 *   typed (`dictationDraft`), and only then deletes the clip.
 * - A failed upload, a closed screen or a killed app keeps the clip:
 *   `pending` lists it, `retry()` sends it again, `discard()` deletes it.
 * - `cancel()` while recording drops the clip; while uploading it stops the
 *   upload and keeps the clip in `pending`.
 * - Recording stops by itself at the server's `max_seconds`, or when the app
 *   leaves the foreground (iOS pauses the microphone there), and is uploaded.
 *
 * `available` is true only when the server says it serves dictation for the
 * project (`getDictationInfo`): a self-host without managed models, or an API
 * older than the route, hides the mic.
 */
import * as React from 'react';
import { File } from 'expo-file-system';
import * as FileSystem from 'expo-file-system/legacy';
import { AppState, Linking } from 'react-native';
import { router } from 'expo-router';
import {
  AudioQuality,
  IOSOutputFormat,
  getRecordingPermissionsAsync,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  type RecordingOptions,
} from 'expo-audio';
import { useQuery } from '@tanstack/react-query';
import { useSharedValue, type SharedValue } from 'react-native-reanimated';
import { getDictationInfo, transcribeDictation } from '@kortix/sdk';

import { useToast } from '@/components/kortix/toast-provider';
import { useAuthContext } from '@/contexts';
import { haptics } from '@/lib/haptics';
import { log } from '@/lib/logger';
import {
  DICTATION_BAR_COUNT,
  DICTATION_MAX_SECONDS,
  dictationDraft,
  dictationFailure,
  levelFromMetering,
  pushLevel,
} from '@/lib/session/dictation';
import { clipFileName, keptClips, removeClip } from '@/lib/session/dictation-clips';
import { registerDictation, dictationReleased } from '@/lib/session/dictation-lifecycle';
import { isDictationConsumed, persistDictationDraft } from '@/stores/composer-draft-store';
import { resetAudioMode } from '@/lib/sounds';

/** One waveform bar per sample. */
const METER_INTERVAL_MS = 80;

/** Mono AAC in an m4a: ~480 KB a minute, well under the 25 MB clip cap at 10 minutes. */
const RECORDING: RecordingOptions = {
  extension: '.m4a',
  sampleRate: 44100,
  numberOfChannels: 1,
  bitRate: 64000,
  isMeteringEnabled: true,
  android: { outputFormat: 'mpeg4', audioEncoder: 'aac' },
  ios: {
    outputFormat: IOSOutputFormat.MPEG4AAC,
    audioQuality: AudioQuality.HIGH,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
  web: { mimeType: 'audio/webm', bitsPerSecond: 64000 },
};

export type DictationState = 'idle' | 'starting' | 'listening' | 'stopping';

const SILENT_LEVELS = Array.from({ length: DICTATION_BAR_COUNT }, () => 0);

export const dictationInfoKey = (projectId: string) => ['dictation-info', projectId] as const;

export interface Dictation {
  /** The server serves dictation for this project: the composer shows the mic. */
  available: boolean;
  state: DictationState;
  /** `state !== 'idle'`: the control row shows the listening bar. */
  active: boolean;
  levels: SharedValue<number[]>;
  /** Kept clips whose words never reached the composer, oldest first. */
  pending: string[];
  start: () => void;
  finish: () => void;
  cancel: () => void;
  /** Send a kept clip again. */
  retry: (uri: string) => void;
  /** Delete a kept clip. */
  discard: (uri: string) => void;
}

// Shared by all mounted composers: a clip cannot be uploaded twice concurrently.
const uploadingClips = new Set<string>();
const consumedClips = new Set<string>();

interface DictationSession {
  userId: string;
  projectId: string;
  draftKey: string | null;
  meter: ReturnType<typeof setInterval> | null;
  upload: AbortController | null;
  /** The clip on disk, kept until its words are in the composer. */
  uri: string | null;
  /** Cancel dropped the clip: delete it once the recorder lets go of it. */
  dropped: boolean;
  /** The words came back and are being saved: Cancel can no longer lose them. */
  saving: boolean;
}

/** Leave the record category, so the next sound plays through the speaker again. */
function endRecordingAudioMode() {
  setAudioModeAsync({ allowsRecording: false }).catch(() => {});
  resetAudioMode();
}

export function useDictation({
  value,
  onChangeText,
  projectId,
  draftKey,
}: {
  value: string;
  onChangeText: (text: string) => void;
  /** The workspace the words are billed to. Without one there is no mic. */
  projectId?: string;
  draftKey?: string | null;
}): Dictation {
  const toast = useToast();
  const { user } = useAuthContext();
  const userId = user?.id;
  const recorder = useAudioRecorder(RECORDING);
  const [state, setState] = React.useState<DictationState>('idle');
  const [pending, setPending] = React.useState<string[]>([]);
  const levels = useSharedValue<number[]>(SILENT_LEVELS);

  const info = useQuery({
    queryKey: dictationInfoKey(projectId ?? ''),
    queryFn: () => getDictationInfo(projectId!),
    enabled: !!projectId,
    // The price and availability change with a deploy, not per visit.
    staleTime: 10 * 60_000,
    retry: false,
  });
  const maxSeconds = info.data?.max_seconds ?? DICTATION_MAX_SECONDS;

  // The session reads the latest props without restarting on every keystroke.
  const valueRef = React.useRef(value);
  valueRef.current = value;
  const onChangeRef = React.useRef(onChangeText);
  onChangeRef.current = onChangeText;
  const draftKeyRef = React.useRef(draftKey);
  draftKeyRef.current = draftKey;
  const projectRef = React.useRef(projectId);
  projectRef.current = projectId;
  const userRef = React.useRef(userId);
  userRef.current = userId;

  const session = React.useRef<DictationSession | null>(null);
  /** The composer this take belongs to changed user, workspace or draft: its words must not land here. */
  const moved = React.useCallback(
    (s: DictationSession) =>
      projectRef.current !== s.projectId || userRef.current !== s.userId || draftKeyRef.current !== s.draftKey,
    []
  );

  const keep = React.useCallback((uri: string) => {
    setPending((list) => (list.includes(uri) ? list : [...list, uri]));
  }, []);
  const forget = React.useCallback((uri: string) => {
    setPending((list) => list.filter((kept) => kept !== uri));
    void removeClip(uri);
  }, []);

  // Clips an earlier screen, launch or failure left on disk for this user and workspace.
  React.useEffect(() => {
    if (!userId || !projectId) {
      setPending([]);
      return;
    }
    let live = true;
    void keptClips(userId, projectId).then((clips) => {
      if (live) setPending(clips.filter((uri) => uri !== session.current?.uri));
    });
    return () => {
      live = false;
    };
  }, [userId, projectId]);

  const teardown = React.useCallback(() => {
    const s = session.current;
    if (!s) return;
    if (s.meter) clearInterval(s.meter);
    session.current = null;
    levels.value = SILENT_LEVELS;
    setState('idle');
  }, [levels]);

  const upload = React.useCallback(
    async (s: DictationSession, uri: string) => {
      const pid = s.projectId;
      if (!pid) {
        teardown();
        keep(uri);
        return;
      }
      if (uploadingClips.has(uri) || consumedClips.has(uri)) {
        teardown();
        return;
      }
      uploadingClips.add(uri);
      setState('stopping');
      const abort = new AbortController();
      s.upload = abort;
      try {
        let text: string;
        try {
          if (await isDictationConsumed(uri)) { teardown(); return; }
          const file = await FileSystem.getInfoAsync(uri);
          if (!file.exists || ('size' in file && file.size === 0)) throw new Error('The saved recording is no longer on this phone.');
          // An Expo `File`, never a `{ uri }` part: `expo/fetch` reads the file's
          // bytes and refuses a React Native uri part ("Unsupported FormDataPart").
          ({ text } = await transcribeDictation(pid, new File(uri), {
            surface: 'mobile',
            signal: abort.signal,
          }));
        } catch (error) {
          // Cancelled or unmounted meanwhile: the clip stays on disk.
          if (session.current !== s) return;
          if (moved(s)) { teardown(); return; }
          teardown();
          keep(uri);
          const failure = dictationFailure(error);
          if (!failure) return;
          log.warn('[dictation] transcription failed', error);
          haptics.error();
          toast.error(failure.message, {
            action: failure.billing
              ? { label: 'Billing', onPress: () => router.push('/billing') }
              : { label: 'Retry', onPress: () => retryRef.current(uri) },
          });
          return;
        }
        // Unmounted meanwhile: no composer to write into, so the clip stays for the next one.
        if (session.current !== s) return;
        if (moved(s)) { teardown(); return; }
        if (text) {
          s.saving = true;
          let base = valueRef.current;
          let next = dictationDraft(base, text);
          try {
            const key = s.draftKey;
            if (!key) throw new Error('No persistent composer draft is available.');
            for (;;) {
              await persistDictationDraft(key, next, uri);
              if (session.current !== s) return;
              if (moved(s)) { teardown(); return; }
              if (valueRef.current === base) break;
              base = valueRef.current;
              next = dictationDraft(base, text);
            }
          } catch (error) {
            log.warn('[dictation] could not save the dictated words', error);
            teardown();
            keep(uri);
            toast.error('Could not save the dictated words. Your recording is kept.');
            return;
          }
          if (session.current !== s) return;
          if (moved(s)) { teardown(); return; }
          onChangeRef.current(next);
          haptics.success();
        } else {
          toast.info("Didn't catch that.");
        }
        teardown();
        // The words are persisted and in the composer: only now may the clip go.
        consumedClips.add(uri);
        forget(uri);
      } finally {
        uploadingClips.delete(uri);
      }
    },
    [forget, keep, moved, teardown, toast]
  );

  const retry = React.useCallback(
    (uri: string) => {
      // One clip at a time: a running recording or upload owns the session.
      if (session.current || !userRef.current || !projectRef.current) return;
      // Reject stale toast closures, foreign clips, and a clip already consumed elsewhere.
      const own = `dictation-${userRef.current}-${projectRef.current}-`;
      if (!uri.split('/').at(-1)?.startsWith(own)) return;
      const s: DictationSession = { userId: userRef.current, projectId: projectRef.current, draftKey: draftKeyRef.current ?? null, meter: null, upload: null, uri, dropped: false, saving: false };
      session.current = s;
      void upload(s, uri);
    },
    [upload]
  );
  const retryRef = React.useRef(retry);
  retryRef.current = retry;

  const finish = React.useCallback(async () => {
    const s = session.current;
    if (!s || s.upload || !s.meter) return;
    haptics.selection();
    clearInterval(s.meter);
    s.meter = null;
    setState('stopping');
    try {
      await recorder.stop();
    } catch (error) {
      log.warn('[dictation] stop failed', error);
    }
    endRecordingAudioMode();
    const uri = s.uri ?? recorder.uri ?? recorder.getStatus().url;
    if (s.dropped) {
      void removeClip(uri); // cancelled while stopping
      return;
    }
    if (session.current !== s) return; // unmounted: the clip stays on disk
    if (!uri) {
      teardown();
      toast.error('Dictation stopped. Try again.');
      return;
    }
    s.uri = uri;
    if (s.projectId !== projectRef.current || s.userId !== userRef.current) {
      teardown();
      return;
    }
    await upload(s, uri);
  }, [recorder, teardown, toast, upload]);

  const start = React.useCallback(async () => {
    const pid = projectRef.current;
    const uid = userRef.current;
    if (session.current || !pid || !uid || dictationReleased(uid)) return;
    haptics.tap();
    const s: DictationSession = { userId: uid, projectId: pid, draftKey: draftKeyRef.current ?? null, meter: null, upload: null, uri: null, dropped: false, saving: false };
    session.current = s;
    setState('starting');

    let granted = false;
    try {
      let permission = await getRecordingPermissionsAsync();
      if (!permission.granted && permission.canAskAgain) permission = await requestRecordingPermissionsAsync();
      granted = permission.granted;
    } catch (error) {
      log.warn('[dictation] permission check failed', error);
    }
    if (session.current !== s) return; // cancelled while the prompt was up
    if (!granted) {
      teardown();
      toast.error('Kortix cannot use the microphone', {
        description: 'Allow the microphone in Settings to dictate.',
        action: { label: 'Settings', onPress: () => void Linking.openSettings() },
      });
      return;
    }

    try {
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      // The document directory, under this user's and workspace's name: it survives routine cache eviction.
      await recorder.prepareToRecordAsync({ ...RECORDING, directory: 'document', fileName: clipFileName(uid, pid) });
      s.uri = recorder.uri;
      if (session.current !== s || dictationReleased(uid)) {
        endRecordingAudioMode();
        void removeClip(s.uri);
        return;
      }
      recorder.record();
    } catch (error) {
      log.warn('[dictation] recording failed to start', error);
      endRecordingAudioMode();
      teardown();
      void removeClip(s.uri);
      toast.error('The microphone is in use by another app.');
      return;
    }
    setState('listening');
    s.meter = setInterval(() => {
      if (session.current !== s) return;
      const status = recorder.getStatus();
      levels.value = pushLevel(levels.value, levelFromMetering(status.metering));
      if (status.durationMillis >= maxSeconds * 1000) void finish();
    }, METER_INTERVAL_MS);
  }, [finish, levels, maxSeconds, recorder, teardown, toast]);

  const cancel = React.useCallback(() => {
    const s = session.current;
    if (!s || s.saving) return;
    haptics.selection();
    if (s.upload) {
      // The take is recorded: stop waiting for its words, keep the clip.
      s.upload.abort();
      teardown();
      if (s.uri) keep(s.uri);
      return;
    }
    // Starting or stopping: `start` and `finish` delete the clip once they see this.
    s.dropped = true;
    const recording = !!s.meter;
    teardown();
    if (recording) {
      recorder
        .stop()
        .catch(() => {})
        .then(() => removeClip(s.uri))
        .finally(endRecordingAudioMode);
    }
  }, [keep, recorder, teardown]);

  const discard = React.useCallback(
    (uri: string) => {
      if (session.current?.uri === uri) return;
      forget(uri);
    },
    [forget]
  );

  // iOS pauses the microphone in the background and may end the app there:
  // stop the take while the app can still close the file, and send it.
  React.useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'background' && session.current?.meter) void finish();
    });
    return () => subscription.remove();
  }, [finish]);

  React.useEffect(() => {
    if (!userId) return;
    return registerDictation(userId, async () => {
      const s = session.current;
      if (!s) return;
      s.upload?.abort();
      if (s.meter) clearInterval(s.meter);
      s.dropped = true;
      teardown();
      try { await recorder.stop(); } catch { /* already released */ }
      endRecordingAudioMode();
      await removeClip(s.uri);
    });
  }, [userId, recorder, teardown]);

  // Leaving the screen mid-dictation stops the microphone. The clip stays on
  // disk, and the next composer of this workspace offers it again.
  React.useEffect(
    () => () => {
      const s = session.current;
      if (!s) return;
      s.upload?.abort();
      if (s.meter) {
        clearInterval(s.meter);
        // The recorder may already be released with the screen (which stops it too).
        try {
          void recorder.stop().catch(() => {});
        } catch {
          // released
        }
        endRecordingAudioMode();
      }
      session.current = null;
    },
    [recorder]
  );

  return {
    available: !!projectId && !!userId && info.data?.available === true,
    state,
    active: state !== 'idle',
    levels,
    pending,
    start: () => void start(),
    finish: () => void finish(),
    cancel,
    retry,
    discard,
  };
}
