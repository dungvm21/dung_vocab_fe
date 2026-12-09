import {
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  computed,
  effect,
  inject,
  input,
  signal,
  viewChildren,
} from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { finalize } from 'rxjs';

import { Card, CardRequest } from '../../core/models/card.model';
import { Deck } from '../../core/models/deck.model';
import { AuthService } from '../../core/services/auth.service';
import { CardService } from '../../core/services/card.service';
import { DeckService } from '../../core/services/deck.service';
import { ReviewService } from '../../core/services/review.service';
import { ApiError } from '../../core/interceptors/auth.interceptor';
import {
  Accent,
  PronunciationService,
  SpeechRecognitionLike,
} from '../../core/services/pronunciation.service';
import { ConfirmModal } from '../dashboard/confirm-modal';
import { DeckFormModal } from '../dashboard/deck-form-modal';

/** Transient toast pushed to the notice queue; auto-dismissed after 5s. */
type Notice = { id: number; text: string; tone: 'success' | 'danger' };

/** Per-card pronunciation practice attempt (mic → transcript comparison). */
type PronCheck = {
  cardId: number;
  status: 'listening' | 'done' | 'error';
  transcript?: string;
  match?: boolean;
};

const NOTICE_TTL_MS = 5000;
const MAX_NOTICES = 3;
/** Natural pause between sequentially spoken terms (Listen All). */
const LISTEN_ALL_PAUSE_MS = 1100;

/** Loosens comparison: case, punctuation and extra whitespace are ignored. */
function normalizeTerm(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

@Component({
  selector: 'app-deck-detail',
  imports: [ReactiveFormsModule, RouterLink, ConfirmModal, DeckFormModal],
  templateUrl: './deck-detail.html',
  styleUrl: './deck-detail.css',
})
export class DeckDetail implements OnInit {
  private readonly fb = inject(FormBuilder);
  private readonly deckService = inject(DeckService);
  private readonly cardService = inject(CardService);
  private readonly reviewService = inject(ReviewService);
  protected readonly auth = inject(AuthService);
  protected readonly pron = inject(PronunciationService);
  private readonly router = inject(Router);

  /** Route param, bound via withComponentInputBinding. */
  readonly deckId = input.required<number>();

  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);
  /** True when GET /decks/{id} returned 404 — deck deleted by its owner. */
  protected readonly notFound = signal(false);
  protected readonly deleting = signal(false);
  protected readonly deleteModalOpen = signal(false);

  /** Hardcoded until the backend exposes a learners-count endpoint. */
  protected readonly learnerCount = signal(0);

  protected readonly deleteConfirmMessage = computed(() =>
    `Đang có ${this.learnerCount()} người đang học deck này. Nếu bạn vẫn muốn xoá, ` +
    `hãy nhập "Xoá" vào ô bên dưới để xác nhận.`,
  );

  protected readonly deck = signal<Deck | null>(null);
  protected readonly cards = signal<Card[]>([]);

  protected readonly editingCardId = signal<number | null>(null);
  protected readonly modalOpen = signal(false);

  /** SRS enrollment — save state is only known after an idempotent save probe. */
  protected readonly savedIds = signal<Set<number>>(new Set());
  protected readonly togglingCardId = signal<number | null>(null);
  protected readonly enrolling = signal(false);

  protected readonly notices = signal<Notice[]>([]);
  private noticeSeq = 0;
  private readonly noticeTimers = new Map<number, ReturnType<typeof setTimeout>>();

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      for (const timer of this.noticeTimers.values()) clearTimeout(timer);
      this.noticeTimers.clear();
      // Kill in-flight audio / queues / mic so nothing outlives the page.
      this.stopListenAll();
      this.recognition?.abort();
      this.pron.stop();
    });

    // Gently scroll the Listen-All highlight into view as the queue advances.
    effect(() => {
      const index = this.listeningIndex();
      if (index < 0) return;
      this.cardEls()[index]?.nativeElement.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      });
    });
  }

  /* -----------------------------------------------------------------------
   * Listening & pronunciation
   * ----------------------------------------------------------------------- */

  /** 0-based index of the term currently spoken by Listen All, -1 = idle. */
  protected readonly listeningIndex = signal(-1);
  protected readonly listeningAll = computed(() => this.listeningIndex() >= 0);
  private listenSession = 0;
  private listenTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly cardEls = viewChildren<ElementRef<HTMLElement>>('cardEl');

  /** Per-card mic practice state (single attempt visible at a time). */
  protected readonly check = signal<PronCheck | null>(null);
  private recognition: SpeechRecognitionLike | null = null;

  /** Plays a single term — also records the accent as the global choice. */
  protected speakTerm(term: string, accent: Accent): void {
    this.pron.accent.set(accent);
    this.pron.speak(term, accent);
  }

  /**
   * Sequentially speaks every term with the active accent + rate. A session
   * token invalidates stale onend callbacks when the queue is stopped mid-way
   * (Chrome fires onend after cancel()).
   */
  protected startListenAll(): void {
    const terms = this.cards().map((c) => c.term);
    if (this.listeningAll() || terms.length === 0) return;

    const session = ++this.listenSession;
    this.playAt(session, terms, 0);
  }

  protected stopListenAll(): void {
    this.listenSession++; // invalidates in-flight onend/pause callbacks
    if (this.listenTimer !== null) {
      clearTimeout(this.listenTimer);
      this.listenTimer = null;
    }
    this.pron.stop();
    this.listeningIndex.set(-1);
  }

  private playAt(session: number, terms: string[], index: number): void {
    if (session !== this.listenSession) return;
    this.listeningIndex.set(index);
    this.pron.speak(terms[index], this.pron.accent(), () => {
      if (session !== this.listenSession) return;
      if (index + 1 < terms.length) {
        this.listenTimer = setTimeout(
          () => this.playAt(session, terms, index + 1),
          LISTEN_ALL_PAUSE_MS,
        );
      } else {
        this.stopListenAll(); // natural completion — clean reset
      }
    });
  }

  /**
   * Mic shadowing: listens once, compares the transcript against the term
   * (case/punctuation-insensitive) and surfaces immediate feedback.
   */
  protected checkPronunciation(cardId: number, term: string): void {
    if (!this.pron.recognitionSupported()) return;
    this.recognition?.abort();

    const rec = this.pron.createRecognition(
      this.pron.accent() === 'UK' ? 'en-GB' : 'en-US',
    );
    if (!rec) return;
    rec.interimResults = false;
    rec.maxAlternatives = 3;
    this.recognition = rec;
    this.check.set({ cardId, status: 'listening' });

    rec.onresult = (event) => {
      const result = event.results[0];
      const alternatives = Array.from({ length: result?.length ?? 0 }, (_, i) =>
        (result?.[i]?.transcript ?? '').trim(),
      ).filter((t) => t.length > 0);
      const target = normalizeTerm(term);
      const match = alternatives.some((t) => {
        const said = normalizeTerm(t);
        return said === target || said.includes(target);
      });
      this.check.set({
        cardId,
        status: 'done',
        transcript: alternatives[0] ?? '',
        match,
      });
    };
    rec.onerror = () => {
      if (this.check()?.cardId === cardId && this.check()?.status === 'listening') {
        this.check.set({ cardId, status: 'error' });
      }
    };
    rec.onend = () => {
      // Ended without a result (silence) — surface an error state.
      if (this.check()?.cardId === cardId && this.check()?.status === 'listening') {
        this.check.set({ cardId, status: 'error' });
      }
    };

    try {
      rec.start();
    } catch {
      // start() throws if the mic is already in use — surface as error.
      this.check.set({ cardId, status: 'error' });
    }
  }

  protected readonly isOwner = computed(
    () => this.deck()?.creatorId === this.auth.currentUser()?.id,
  );

  /** Fork = save a private copy — offered to any logged-in non-owner viewer. */
  protected readonly canFork = computed(
    () => this.auth.isLoggedIn() && !this.isOwner(),
  );
  protected readonly forking = signal(false);

  protected readonly togglingFavorite = signal(false);

  /**
   * Active-recall mask: hides all definitions until individually revealed.
   * Toggling the mask off/on resets per-card reveals for predictable state.
   */
  protected readonly definitionsHidden = signal(false);
  protected readonly revealedIds = signal<Set<number>>(new Set());

  protected toggleDefinitions(): void {
    this.definitionsHidden.update((v) => !v);
    this.revealedIds.set(new Set());
  }

  protected isDefinitionMasked(cardId: number): boolean {
    return this.definitionsHidden() && !this.revealedIds().has(cardId);
  }

  protected toggleReveal(cardId: number): void {
    this.revealedIds.update((ids) => {
      const next = new Set(ids);
      if (next.has(cardId)) {
        next.delete(cardId);
      } else {
        next.add(cardId);
      }
      return next;
    });
  }

  protected readonly isEmpty = computed(
    () => !this.loading() && this.error() === null && this.cards().length === 0,
  );

  protected pushNotice(text: string, tone: Notice['tone']): void {
    const id = ++this.noticeSeq;
    this.notices.update((list) => [...list, { id, text, tone }].slice(-MAX_NOTICES));
    this.noticeTimers.set(
      id,
      setTimeout(() => this.dismissNotice(id), NOTICE_TTL_MS),
    );
  }

  protected dismissNotice(id: number): void {
    const timer = this.noticeTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.noticeTimers.delete(id);
    }
    this.notices.update((list) => list.filter((n) => n.id !== id));
  }

  protected readonly addForm = this.fb.nonNullable.group({
    term: ['', [Validators.required, Validators.maxLength(255)]],
    definition: ['', [Validators.required, Validators.maxLength(2000)]],
    hint: ['', [Validators.maxLength(1000)]],
  });
  protected readonly editForm = this.fb.nonNullable.group({
    term: ['', [Validators.required, Validators.maxLength(255)]],
    definition: ['', [Validators.required, Validators.maxLength(2000)]],
    hint: ['', [Validators.maxLength(1000)]],
  });

  ngOnInit(): void {
    this.load();
  }

  protected startEdit(card: Card): void {
    this.editingCardId.set(card.id);
    this.editForm.setValue({
      term: card.term,
      definition: card.definition,
      hint: card.hint ?? '',
    });
  }

  protected cancelEdit(): void {
    this.editingCardId.set(null);
  }

  protected saveDeckChanges(): void {
    this.deckService.getDeck(this.deckId()).subscribe({
      next: (updated) => this.deck.set(updated),
      error: (err: Error) => this.error.set(err.message),
    });
  }

  protected addCard(): void {
    if (this.addForm.invalid) {
      this.addForm.markAllAsTouched();
      return;
    }

    const { term, definition, hint } = this.addForm.getRawValue();
    const payload: CardRequest = { term, definition, hint: hint || undefined };
    this.cardService.createCard(this.deckId(), payload).subscribe({
      next: (card) => {
        this.cards.update((cards) => [...cards, card]);
        this.addForm.reset();
      },
      error: (err: Error) => this.error.set(err.message),
    });
  }

  protected updateCard(cardId: number): void {
    if (this.editForm.invalid) {
      this.editForm.markAllAsTouched();
      return;
    }

    const { term, definition, hint } = this.editForm.getRawValue();
    const payload: CardRequest = { term, definition, hint: hint || undefined };
    this.cardService.updateCard(this.deckId(), cardId, payload).subscribe({
      next: (updated) => {
        this.cards.update((cards) => cards.map((c) => (c.id === cardId ? updated : c)));
        this.editingCardId.set(null);
      },
      error: (err: Error) => this.error.set(err.message),
    });
  }

  protected deleteCard(cardId: number): void {
    if (!confirm('Xóa thẻ này?')) return;

    this.cardService.deleteCard(this.deckId(), cardId).subscribe({
      next: () => {
        this.cards.update((cards) => cards.filter((c) => c.id !== cardId));
        this.savedIds.update((ids) => {
          const n = new Set(ids);
          n.delete(cardId);
          return n;
        });
      },
      error: (err: Error) => this.error.set(err.message),
    });
  }

  /**
   * Owner-only. Backend cascades: cards plus every learner's study/SRS rows
   * are wiped and learners get a notification email — hence the typed-
   * confirmation modal instead of a plain confirm().
   */
  protected openDeleteModal(): void {
    this.deleteModalOpen.set(true);
  }

  /**
   * Heart next to the deck title. State is applied from the toggle response
   * (never optimistic). A 404 means the deck was deleted/unpublished while
   * viewing — show the not-found view.
   */
  protected toggleFavorite(): void {
    const current = this.deck();
    if (!current || this.togglingFavorite()) return;

    this.togglingFavorite.set(true);
    this.deckService.toggleFavorite(current.id).subscribe({
      next: ({ favorited }) => {
        this.togglingFavorite.set(false);
        this.deck.update((d) => (d ? { ...d, favorited } : d));
        this.pushNotice(
          favorited ? 'Đã thêm vào yêu thích.' : 'Đã bỏ yêu thích.',
          favorited ? 'success' : 'danger',
        );
      },
      error: (err: ApiError) => {
        this.togglingFavorite.set(false);
        if (err.status === 404) {
          this.notFound.set(true);
        } else {
          this.pushNotice(err.message, 'danger');
        }
      },
    });
  }

  /**
   * Fork = save a private, editable copy of this deck (all cards copied).
   * Success lands on the new deck page, which is fully owner-editable.
   * A 404 means the deck was deleted/unpublished while viewing.
   */
  protected forkDeck(): void {
    const current = this.deck();
    if (!current || this.forking()) return;

    this.forking.set(true);
    this.deckService.forkDeck(current.id).subscribe({
      next: (copy) => {
        this.forking.set(false);
        void this.router.navigate(['/decks', copy.id]);
      },
      error: (err: ApiError) => {
        this.forking.set(false);
        if (err.status === 404) {
          this.notFound.set(true);
        } else {
          this.pushNotice(err.message, 'danger');
        }
      },
    });
  }

  /** Runs after the user typed "Xoá" in the ConfirmModal. */
  protected deleteDeck(): void {
    if (this.deleting()) return;

    this.deleting.set(true);
    this.deckService.deleteDeck(this.deckId()).subscribe({
      next: () => {
        this.deleteModalOpen.set(false);
        void this.router.navigate(['/dashboard']);
      },
      error: (err: Error) => {
        this.deleting.set(false);
        this.pushNotice(err.message, 'danger');
      },
    });
  }

  /** Adds every card of this deck to the user's SRS review queue. */
  protected enrollDeck(): void {
    if (this.enrolling()) return;

    this.enrolling.set(true);
    this.reviewService.enrollDeck(this.deckId()).subscribe({
      next: (result) => {
        this.enrolling.set(false);
        this.pushNotice(
          result.newlyEnrolled === 0 && result.totalCards > 0
            ? `Cả ${result.alreadyEnrolled} thẻ đã có trong hàng ôn tập.`
            : `Đã thêm ${result.newlyEnrolled}/${result.totalCards} thẻ vào hàng ôn tập — vào "Ôn tập" để bắt đầu.`,
          'success',
        );
        this.savedIds.update(
          (current) => new Set([...current, ...this.cards().map((c) => c.id)]));
      },
      error: (err: Error) => {
        this.enrolling.set(false);
        this.pushNotice(err.message, 'danger');
      },
    });
  }

  /**
   * Toggles one card in the SRS queue. Initial state is unknown (no GET endpoint),
   * so the first click is an idempotent save probe: saved=false means it was
   * already enqueued — mark it saved and show the remove action from now on.
   */
  protected toggleReviewQueue(card: Card): void {
    if (this.togglingCardId() !== null) return;

    this.togglingCardId.set(card.id);
    if (this.savedIds().has(card.id)) {
      this.reviewService.removeCard(card.id).subscribe({
        next: () => {
          this.savedIds.update((ids) => {
            const next = new Set(ids);
            next.delete(card.id);
            return next;
          });
          this.pushNotice(`Đã xoá "${card.term}" khỏi ôn tập.`, 'danger');
          this.togglingCardId.set(null);
        },
        error: (err: Error) => {
          this.error.set(err.message);
          this.togglingCardId.set(null);
        },
      });
    } else {
      this.reviewService.saveCard(card.id).subscribe({
        next: (result) => {
          this.savedIds.update((ids) => new Set(ids).add(card.id));
          if (result.saved) {
            this.pushNotice(`Đã thêm "${card.term}" vào ôn tập.`, 'success');
          }
          this.togglingCardId.set(null);
        },
        error: (err: Error) => {
          this.error.set(err.message);
          this.togglingCardId.set(null);
        },
      });
    }
  }

  private load(): void {
    const deckId = this.deckId();
    this.loading.set(true);
    this.error.set(null);

    this.deckService.getDeck(deckId).subscribe({
      next: (deck) => this.deck.set(deck),
      error: (err: ApiError) => {
        if (err.status === 404) {
          this.notFound.set(true);
        } else {
          this.error.set(err.message);
        }
      },
    });

    this.cardService
      .getCards(deckId)
      .pipe(finalize(() => this.loading.set(false)))
      .subscribe({
        next: (cards) => this.cards.set(cards),
        error: (err: ApiError) => {
          if (err.status === 404) return; // deck-level 404 already handled above
          this.error.set(err.message);
        },
      });

    this.reviewService
      .getSavedCardIds()
      .subscribe({
        next: (ids) =>
          this.savedIds.update((current) => new Set([...current, ...ids])),
        error: () => undefined
      })
  }
}
