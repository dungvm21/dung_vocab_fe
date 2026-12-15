import {
  Component,
  DestroyRef,
  OnInit,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { finalize } from 'rxjs';

import { Card } from '../../core/models/card.model';
import { Deck } from '../../core/models/deck.model';
import { DeckProgress, StudyAnswerResponse } from '../../core/models/study.model';
import { CardService } from '../../core/services/card.service';
import { DeckService } from '../../core/services/deck.service';
import { PronunciationService } from '../../core/services/pronunciation.service';
import { StudyService } from '../../core/services/study.service';

type StudyTab = 'flip' | 'quiz';

/** Quiz direction chosen in the toolbar (MIXED randomizes per question). */
type QuizDirection = 'DEF_TO_TERM' | 'TERM_TO_DEF' | 'MIXED' | 'AUDIO_TO_TERM';

/** Direction a concrete question was generated with (MIXED already resolved). */
type QuestionDirection = Exclude<QuizDirection, 'MIXED'>;

interface QuizOptionView {
  cardId: number;
  /** Term or definition, depending on direction. */
  text: string;
}

/** Client-generated multiple-choice question; answers still submit to the API. */
interface QuizQuestionView {
  cardId: number;
  direction: QuestionDirection;
  /** Prompt text (definition for DEF→TERM, term otherwise). Hidden while an audio question is unanswered. */
  prompt: string;
  /** The answer term — used to reveal audio questions after answering. */
  term: string;
  options: QuizOptionView[];
}

const QUIZ_SIZE = 10;
const MAX_OPTIONS = 4;

@Component({
  selector: 'app-study',
  imports: [RouterLink],
  templateUrl: './study.html',
  styleUrl: './study.css',
  host: { '(document:keydown)': 'onKeydown($event)' },
})
export class Study implements OnInit {
  private readonly deckService = inject(DeckService);
  private readonly cardService = inject(CardService);
  private readonly studyService = inject(StudyService);
  private readonly router = inject(Router);
  protected readonly pron = inject(PronunciationService);

  /** Route param, bound via withComponentInputBinding. */
  readonly deckId = input.required<number>();

  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);

  protected readonly deck = signal<Deck | null>(null);
  protected readonly cards = signal<Card[]>([]);

  // ── Flip mode state ────────────────────────────────────────────────
  protected readonly tab = signal<StudyTab>('flip');
  protected readonly index = signal(0);
  protected readonly flipped = signal(false);
  protected readonly shuffled = signal(false);

  // ── Quiz mode state ────────────────────────────────────────────────
  protected readonly quizDirection = signal<QuizDirection>('DEF_TO_TERM');
  protected readonly questions = signal<QuizQuestionView[]>([]);
  protected readonly quizIndex = signal(0);
  protected readonly selectedOptionId = signal<number | null>(null);
  protected readonly lastAnswer = signal<StudyAnswerResponse | null>(null);
  protected readonly deckProgress = signal<DeckProgress | null>(null);
  protected readonly quizFinished = signal(false);

  protected readonly currentCard = computed<Card | null>(() => this.cards()[this.index()] ?? null);
  protected readonly progress = computed(() => `${this.index() + 1} / ${this.cards().length}`);
  protected readonly progressPercent = computed(() =>
    this.cards().length === 0 ? 0 : ((this.index() + 1) / this.cards().length) * 100,
  );

  protected readonly currentQuestion = computed(() => this.questions()[this.quizIndex()] ?? null);
  protected readonly answered = computed(() => this.lastAnswer() !== null);

  /** Hint line under the title, follows the selected quiz direction. */
  protected readonly quizSubtitle = computed(() => {
    switch (this.quizDirection()) {
      case 'TERM_TO_DEF':
        return 'Chọn định nghĩa đúng cho mỗi thuật ngữ.';
      case 'MIXED':
        return 'Trộn hai chiều: định nghĩa ↔ thuật ngữ.';
      case 'AUDIO_TO_TERM':
        return 'Nghe từ được đọc rồi chọn thuật ngữ đúng.';
      default:
        return 'Chọn thuật ngữ đúng cho mỗi định nghĩa.';
    }
  });

  constructor() {
    // Don't let quiz audio leak into other views after leaving study mode.
    inject(DestroyRef).onDestroy(() => this.pron.stop());

    // Auto-play the term when an audio question (Nghe → Chọn từ) appears.
    effect(() => {
      const question = this.currentQuestion();
      if (!question || question.direction !== 'AUDIO_TO_TERM' || this.answered()) return;
      this.pron.speak(question.term, this.pron.accent());
    });
  }

  ngOnInit(): void {
    this.load();
  }

  // ── Tabs ───────────────────────────────────────────────────────────

  protected setTab(tab: StudyTab): void {
    this.tab.set(tab);
    if (tab === 'quiz' && this.questions().length === 0 && !this.quizFinished()) {
      this.startQuiz();
    }
  }

  /**
   * Leaves study mode. Mid-quiz (at least one answer submitted, quiz not yet
   * finished) asks for confirmation — submitted answers are already persisted
   * per-click, so only the current question sequence is at stake.
   */
  protected exitStudy(target: 'deck' | 'dashboard'): void {
    if (this.tab() === 'quiz' && this.answered() && !this.quizFinished()) {
      const ok = confirm(
        'Bạn đang giữa bài trắc nghiệm. Các câu đã trả lời đều đã được ghi nhận, ' +
        'nhưng dừng bây giờ sẽ mất vị trí câu hỏi hiện tại. Xác nhận thoát?',
      );
      if (!ok) return;
    }
    void this.router.navigate(
      target === 'dashboard' ? ['/dashboard'] : ['/decks', this.deckId()],
    );
  }

  // ── Flip mode ──────────────────────────────────────────────────────

  protected flip(): void {
    this.flipped.update((value) => !value);
  }

  protected next(): void {
    if (this.index() < this.cards().length - 1) {
      this.index.update((i) => i + 1);
      this.flipped.set(false);
    }
  }

  protected previous(): void {
    if (this.index() > 0) {
      this.index.update((i) => i - 1);
      this.flipped.set(false);
    }
  }

  protected toggleShuffle(): void {
    this.shuffled.update((value) => !value);
    if (this.shuffled()) {
      this.cards.update((cards) => this.shuffle(cards));
    }
    this.index.set(0);
    this.flipped.set(false);
  }

  // ── Quiz mode ──────────────────────────────────────────────────────

  /**
   * Switches question direction and regenerates the session. Answers already
   * submitted stay persisted server-side; deck mastery progress is untouched.
   */
  protected setQuizDirection(direction: QuizDirection): void {
    if (this.quizDirection() === direction) return;
    this.quizDirection.set(direction);
    this.startQuiz();
  }

  /** Re-plays the term of the current audio question. */
  protected replayAudio(): void {
    const question = this.currentQuestion();
    if (question) this.pron.speak(question.term, this.pron.accent());
  }

  /**
   * Generates questions client-side from the loaded cards (the backend quiz
   * endpoint only supports Definition→Term). The submit flow is unchanged —
   * `submitAnswer` only needs cardId/selectedCardId, so mastery scoring works
   * identically for every direction.
   */
  protected startQuiz(): void {
    this.error.set(null);
    this.quizIndex.set(0);
    this.selectedOptionId.set(null);
    this.lastAnswer.set(null);
    this.quizFinished.set(false);
    this.questions.set(this.buildQuiz());
  }

  private buildQuiz(): QuizQuestionView[] {
    const picked = this.shuffle(this.cards()).slice(0, QUIZ_SIZE);
    return picked.map((card) => {
      const chosen = this.quizDirection();
      const direction: QuestionDirection =
        chosen === 'MIXED'
          ? Math.random() < 0.5
            ? 'DEF_TO_TERM'
            : 'TERM_TO_DEF'
          : chosen;

      if (direction === 'TERM_TO_DEF') {
        return {
          cardId: card.id,
          direction,
          prompt: card.term,
          term: card.term,
          options: this.buildOptions(card, (c) => c.definition),
        };
      }

      return {
        cardId: card.id,
        direction,
        prompt: card.definition || card.hint || card.term,
        term: card.term,
        options: this.buildOptions(card, (c) => c.term),
      };
    });
  }

  /**
   * Answer option plus distractors drawn from other cards. Distractors dedupe
   * by normalized text, so duplicate terms/definitions in a deck never produce
   * two identical choices. Option count shrinks on small decks.
   */
  private buildOptions(answer: Card, textOf: (card: Card) => string): QuizOptionView[] {
    const targetCount = Math.min(MAX_OPTIONS, this.cards().length);
    const answerText = textOf(answer);
    const seen = new Set([answerText.trim().toLowerCase()]);
    const picked: QuizOptionView[] = [{ cardId: answer.id, text: answerText }];

    for (const card of this.shuffle(this.cards().filter((c) => c.id !== answer.id))) {
      const text = textOf(card);
      const key = text.trim().toLowerCase();
      if (key === '' || seen.has(key)) continue;
      seen.add(key);
      picked.push({ cardId: card.id, text });
      if (picked.length >= targetCount) break;
    }
    return this.shuffle(picked);
  }

  private shuffle<T>(items: T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }

  protected selectOption(cardId: number): void {
    const question = this.currentQuestion();
    if (!question || this.answered()) return;

    this.selectedOptionId.set(cardId);
    this.studyService.submitAnswer(this.deckId(), {
      cardId: question.cardId,
      selectedCardId: cardId,
      mode: 'MULTIPLE_CHOICE',
    }).subscribe({
      next: (response) => {
        this.lastAnswer.set(response);
        this.deckProgress.set(response.deckProgress);
      },
      error: (err: Error) => {
        this.error.set(err.message);
        this.selectedOptionId.set(null);
      },
    });
  }

  protected skipQuestion(): void {
    const question = this.currentQuestion();
    if (!question || this.answered()) return;

    this.studyService.submitAnswer(this.deckId(), {
      cardId: question.cardId,
      selectedCardId: null,
      mode: 'MULTIPLE_CHOICE',
    }).subscribe({
      next: (response) => {
        this.lastAnswer.set(response);
        this.deckProgress.set(response.deckProgress);
      },
      error: (err: Error) => this.error.set(err.message),
    });
  }

  protected nextQuestion(): void {
    if (this.quizIndex() < this.questions().length - 1) {
      this.quizIndex.update((i) => i + 1);
      this.selectedOptionId.set(null);
      this.lastAnswer.set(null);
    } else {
      this.quizFinished.set(true);
    }
  }

  /** Did the given option win/lose? Only meaningful after answering. */
  protected optionState(cardId: number): 'correct' | 'wrong' | 'idle' {
    const answer = this.lastAnswer();
    if (!answer) return 'idle';
    if (cardId === answer.correctCardId) return 'correct';
    if (cardId === this.selectedOptionId()) return 'wrong';
    return 'idle';
  }

  // ── Keyboard ───────────────────────────────────────────────────────

  protected onKeydown(event: KeyboardEvent): void {
    // Never hijack keys while typing in form fields, or with modifiers held.
    if (this.isTypingTarget(event) || event.ctrlKey || event.metaKey || event.altKey) return;

    if (this.tab() === 'flip') {
      if (event.key === 'ArrowRight') this.next();
      else if (event.key === 'ArrowLeft') this.previous();
      else if (event.key === ' ' || event.key === 'Enter') {
        event.preventDefault();
        this.flip();
      }
      return;
    }

    this.handleQuizKey(event);
  }

  /** Quiz shortcuts: `1`–`4` selects an option, Enter/Space advances. */
  private handleQuizKey(event: KeyboardEvent): void {
    if (this.quizFinished()) return;

    if (event.key === 'Enter' || event.key === ' ') {
      // Focused buttons/links already handle Enter/Space natively (e.g.
      // "Nghe lại", "Câu sau →") — stepping in here would double-trigger.
      const el = event.target as HTMLElement | null;
      if (el && (el.tagName === 'BUTTON' || el.tagName === 'A')) return;
      if (!this.answered()) return;
      event.preventDefault(); // keep Space from scrolling the page
      this.nextQuestion();
      return;
    }

    if (/^[1-4]$/.test(event.key)) {
      const question = this.currentQuestion();
      if (!question || this.answered()) return;
      const option = question.options[Number(event.key) - 1];
      if (option) this.selectOption(option.cardId);
    }
  }

  /** True when the keystroke originates from editable form content. */
  private isTypingTarget(event: KeyboardEvent): boolean {
    const el = event.target as HTMLElement | null;
    if (!el) return false;
    return (
      el.tagName === 'INPUT' ||
      el.tagName === 'TEXTAREA' ||
      el.tagName === 'SELECT' ||
      el.isContentEditable
    );
  }

  // ── Loading ────────────────────────────────────────────────────────

  private load(): void {
    const deckId = this.deckId();
    this.loading.set(true);
    this.error.set(null);

    this.deckService.getDeck(deckId).subscribe({
      next: (deck) => this.deck.set(deck),
      error: (err: Error) => this.error.set(err.message),
    });

    this.cardService
      .getCards(deckId)
      .pipe(finalize(() => this.loading.set(false)))
      .subscribe({
        next: (cards) => this.cards.set(cards),
        error: (err: Error) => this.error.set(err.message),
      });
  }
}
