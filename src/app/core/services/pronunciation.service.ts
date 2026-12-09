import { computed, Injectable, signal } from '@angular/core';

export type Accent = 'US' | 'UK';

/** Currently spoken term + accent, or null when silent. */
export interface SpeakingState {
  text: string;
  accent: Accent;
}

/* ---------------------------------------------------------------------------
 * Minimal typings for SpeechRecognition (standard + webkit-prefixed form).
 * Not all TS lib targets include them, so declare the subset we use.
 * ------------------------------------------------------------------------- */
export interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onend: (() => void) | null;
}

export interface SpeechRecognitionEventLike {
  results: {
    readonly length: number;
    [index: number]: {
      readonly length: number;
      isFinal: boolean;
      [index: number]: { transcript: string; confidence: number };
    };
  };
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

declare global {
  interface Window {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  }
}

/**
 * Native text-to-speech (+ optional speech recognition) via the Web Speech
 * API — no external dependency. Exposes reactive state so buttons can show
 * playback feedback and degrade gracefully on unsupported browsers.
 */
@Injectable({ providedIn: 'root' })
export class PronunciationService {
  /** False when the browser exposes no speechSynthesis at all. */
  readonly supported = signal(
    typeof window !== 'undefined' && 'speechSynthesis' in window,
  );

  /** False when SpeechRecognition / webkitSpeechRecognition is unavailable. */
  readonly recognitionSupported = signal(
    typeof window !== 'undefined' &&
      !!(window.SpeechRecognition ?? window.webkitSpeechRecognition),
  );

  /** Term + accent currently spoken (set immediately, cleared on end/error). */
  readonly speaking = signal<SpeakingState | null>(null);

  /** Global accent choice — per-card US/UK clicks and the toolbar update it. */
  readonly accent = signal<Accent>('US');

  /** Playback rate applied to every utterance (0.75x slow, 1x normal). */
  readonly rate = signal<0.75 | 1>(1);

  private readonly voices = signal<SpeechSynthesisVoice[]>([]);

  /** An en-US voice exists (exact match). */
  readonly usAvailable = computed(() => this.hasExactVoice('en-US'));
  /** An en-GB voice exists (exact match). */
  readonly ukAvailable = computed(() => this.hasExactVoice('en-GB'));
  /** Any English voice exists — accent buttons fall back to it when no exact match. */
  readonly anyEnglishAvailable = computed(() =>
    this.voices().some((v) => this.normalizedLang(v).startsWith('en')),
  );

  constructor() {
    if (!this.supported()) return;
    const synth = window.speechSynthesis;

    const load = () => this.voices.set(synth.getVoices());
    load();
    // Chrome populates the voice list asynchronously — voiceschanged fires
    // when ready (some browsers never fire it, hence the one retry).
    synth.addEventListener('voiceschanged', load);
    setTimeout(load, 500);
  }

  /**
   * Speaks `text` with the requested accent at the current global rate.
   * Cancels any current utterance first so rapid clicks across cards never
   * queue up. `onend` fires after utterance end AND error — callers chaining
   * sequences must guard stale callbacks themselves (session token).
   */
  speak(text: string, accent: Accent, onend?: () => void): void {
    if (!this.supported()) {
      onend?.();
      return;
    }
    const synth = window.speechSynthesis;
    synth.cancel();

    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = accent === 'US' ? 'en-US' : 'en-GB';
    utterance.rate = this.rate();
    const voice = this.pickVoice(accent);
    if (voice) utterance.voice = voice;

    const done = () => {
      const current = this.speaking();
      if (current?.text === text && current?.accent === accent) {
        this.speaking.set(null);
      }
      onend?.();
    };
    utterance.onend = done;
    utterance.onerror = done;

    this.speaking.set({ text, accent });
    synth.speak(utterance);
  }

  /** Kills playback and clears state (used on component destroy). */
  stop(): void {
    if (!this.supported()) return;
    window.speechSynthesis.cancel();
    this.speaking.set(null);
  }

  /** Factory for a recognition instance in the given language, or null. */
  createRecognition(lang: string): SpeechRecognitionLike | null {
    if (!this.recognitionSupported()) return null;
    const Ctor = window.SpeechRecognition ?? window.webkitSpeechRecognition;
    return Ctor ? new Ctor() : null;
  }

  /**
   * Best voice for an accent: exact lang match first (preferring a local,
   * non-network voice), then any en-* voice as fallback, else null —
   * the utterance still speaks using the browser default via utterance.lang.
   */
  private pickVoice(accent: Accent): SpeechSynthesisVoice | null {
    const target = accent === 'US' ? 'en-US' : 'en-GB';
    const voices = this.voices();
    return (
      voices.find((v) => this.normalizedLang(v) === target && v.localService) ??
      voices.find((v) => this.normalizedLang(v) === target) ??
      voices.find((v) => this.normalizedLang(v).startsWith('en')) ??
      null
    );
  }

  private hasExactVoice(lang: string): boolean {
    return this.voices().some((v) => this.normalizedLang(v) === lang);
  }

  /** Normalizes Safari's en_US style to en-US. */
  private normalizedLang(voice: SpeechSynthesisVoice): string {
    return voice.lang.replace('_', '-');
  }
}
