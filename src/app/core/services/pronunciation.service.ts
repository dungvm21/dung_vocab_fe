import { computed, Injectable, signal } from '@angular/core';

export type Accent = 'US' | 'UK';

/** Currently spoken term + accent, or null when silent. */
export interface SpeakingState {
  text: string;
  accent: Accent;
}

/**
 * Native text-to-speech via the Web Speech API — no external dependency.
 * Exposes reactive state so buttons can show playback feedback and disable
 * gracefully when the browser has no English voice.
 */
@Injectable({ providedIn: 'root' })
export class PronunciationService {
  /** False when the browser exposes no speechSynthesis at all. */
  readonly supported = signal(
    typeof window !== 'undefined' && 'speechSynthesis' in window,
  );

  /** Term + accent currently spoken (set immediately, cleared on end/error). */
  readonly speaking = signal<SpeakingState | null>(null);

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
   * Speaks `text` with the requested accent. Cancels any current utterance
   * first so rapid clicks across cards never queue up. Speaking state is set
   * optimistically and cleared by onend/onerror (or stop()).
   */
  speak(text: string, accent: Accent): void {
    if (!this.supported()) return;
    const synth = window.speechSynthesis;
    synth.cancel();

    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = accent === 'US' ? 'en-US' : 'en-GB';
    const voice = this.pickVoice(accent);
    if (voice) utterance.voice = voice;

    const done = () => {
      const current = this.speaking();
      if (current?.text === text && current?.accent === accent) {
        this.speaking.set(null);
      }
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
