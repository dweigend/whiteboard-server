import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { transcribeAudio } from "./api";
import { useReport } from "./ui";

export const ServerTranscribeContext = createContext(false);

type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};
type Phase = "idle" | "starting" | "recording" | "transcribing";
type Session = {
  phase: Exclude<Phase, "idle">;
  stop?: () => void;
  cancel?: () => void;
  timer?: number;
};

const mimeTypes = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
const recordingLimit = 60_000;

function permissionError(error: unknown) {
  return error instanceof DOMException && ["NotAllowedError", "SecurityError"].includes(error.name);
}

export function useVoiceInput(onText: (text: string) => void) {
  const report = useReport();
  const serverTranscribe = useContext(ServerTranscribeContext);
  const server =
    serverTranscribe &&
    typeof MediaRecorder !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function";
  const speechWindow: SpeechWindow = window;
  const BrowserRecognition = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
  const active = useRef<Session | undefined>(undefined);
  const receive = useRef(onText);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");

  useLayoutEffect(() => {
    receive.current = onText;
  }, [onText]);

  useEffect(
    () => () => {
      const current = active.current;
      active.current = undefined;
      clearTimeout(current?.timer);
      current?.cancel?.();
    },
    [],
  );

  function move(session: Session, next: Session["phase"]) {
    session.phase = next;
    setPhase(next);
  }

  function finish(session: Session, failure = "") {
    if (active.current !== session) return false;
    active.current = undefined;
    clearTimeout(session.timer);
    session.cancel?.();
    setError(failure);
    setPhase("idle");
    return true;
  }

  function deliver(session: Session, transcript: string) {
    const text = transcript.trim();
    if (finish(session, text ? "" : "No speech was recognized.") && text) receive.current(text);
  }

  async function record(session: Session) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const stopTracks = () => {
        for (const track of stream.getTracks()) track.stop();
      };
      if (active.current !== session) {
        stopTracks();
        return;
      }
      session.cancel = stopTracks;
      const mimeType = mimeTypes.find((type) => MediaRecorder.isTypeSupported(type));
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      const controller = new AbortController();
      const chunks: Blob[] = [];
      session.cancel = () => {
        recorder.onstop = null;
        recorder.ondataavailable = null;
        recorder.onerror = null;
        stopTracks();
        controller.abort();
      };
      recorder.ondataavailable = ({ data }) => {
        if (data.size) chunks.push(data);
      };
      recorder.onerror = () => finish(session, "Could not record audio.");
      recorder.onstop = async () => {
        stopTracks();
        clearTimeout(session.timer);
        if (active.current !== session) return;
        move(session, "transcribing");
        try {
          const audio = new Blob(chunks, { type: recorder.mimeType || chunks[0]?.type });
          if (!audio.size) {
            finish(session, "No audio was recorded.");
            return;
          }
          const { text } = await transcribeAudio(audio, undefined, controller.signal);
          deliver(session, text);
        } catch (failure) {
          if (active.current === session) finish(session, report(failure));
        }
      };
      session.stop = () => {
        if (recorder.state === "inactive") {
          finish(session, "No audio was recorded.");
          return;
        }
        move(session, "transcribing");
        clearTimeout(session.timer);
        try {
          recorder.stop();
        } catch {
          finish(session, "Could not stop recording.");
        } finally {
          stopTracks();
        }
      };
      recorder.start();
      move(session, "recording");
      session.timer = window.setTimeout(session.stop, recordingLimit);
    } catch (failure) {
      finish(
        session,
        permissionError(failure) ? "Microphone permission denied." : "Could not start recording.",
      );
    }
  }

  function recognize(session: Session, RecognitionClass: new () => Recognition) {
    try {
      const recognition = new RecognitionClass();
      recognition.lang = navigator.language || "en-US";
      recognition.continuous = false;
      recognition.interimResults = false;
      let transcript = "";
      recognition.onresult = ({ results }) => {
        transcript = Array.from(results, (result) => result[0]?.transcript ?? "").join(" ");
      };
      recognition.onend = () => {
        session.cancel = undefined;
        deliver(session, transcript);
      };
      recognition.onerror = ({ error }) =>
        finish(
          session,
          error === "network"
            ? "Browser speech recognition is unavailable. Configure STT_ENDPOINT_URL for server transcription."
            : error === "not-allowed" || error === "service-not-allowed"
              ? "Microphone permission denied."
              : error === "no-speech"
                ? "No speech was recognized."
                : "Could not recognize speech.",
        );
      session.cancel = () => {
        recognition.onresult = null;
        recognition.onerror = null;
        recognition.onend = null;
        try {
          recognition.abort();
        } catch {
          // The recognition service may have already ended.
        }
      };
      session.stop = () => {
        move(session, "transcribing");
        clearTimeout(session.timer);
        try {
          recognition.stop();
        } catch {
          finish(session, "Could not stop recording.");
        }
      };
      recognition.start();
      move(session, "recording");
      session.timer = window.setTimeout(session.stop, recordingLimit);
    } catch (failure) {
      finish(
        session,
        permissionError(failure)
          ? "Microphone permission denied."
          : "Could not start speech recognition.",
      );
    }
  }

  return {
    available: Boolean(server || BrowserRecognition),
    phase,
    error,
    cancel() {
      if (active.current) finish(active.current);
    },
    toggle() {
      if (active.current) {
        if (active.current.phase === "recording") active.current.stop?.();
        else finish(active.current);
        return;
      }
      if (!server && !BrowserRecognition) return;
      const session: Session = { phase: "starting" };
      active.current = session;
      setError("");
      setPhase("starting");
      if (server) void record(session);
      else if (BrowserRecognition) recognize(session, BrowserRecognition);
    },
  };
}
