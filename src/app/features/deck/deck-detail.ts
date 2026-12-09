import { Component, DestroyRef, OnInit, computed, inject, input, signal } from '@angular/core';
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
import { PronunciationService } from '../../core/services/pronunciation.service';
import { ConfirmModal } from '../dashboard/confirm-modal';
import { DeckFormModal } from '../dashboard/deck-form-modal';

/** Transient toast pushed to the notice queue; auto-dismissed after 5s. */
type Notice = { id: number; text: string; tone: 'success' | 'danger' };

const NOTICE_TTL_MS = 5000;
const MAX_NOTICES = 3;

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
      // Kill any in-flight utterance so audio doesn't outlive the page.
      this.pron.stop();
    });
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
