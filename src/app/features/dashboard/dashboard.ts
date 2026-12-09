import { DatePipe } from '@angular/common';
import { Component, computed, effect, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { finalize } from 'rxjs';

import { Deck, DeckRequest } from '../../core/models/deck.model';
import { ApiError } from '../../core/interceptors/auth.interceptor';
import { AuthService } from '../../core/services/auth.service';
import { DeckService } from '../../core/services/deck.service';
import { DeckFormModal } from './deck-form-modal';

type Tab = 'mine' | 'public' | 'favorites';

const TAB_KEY = 'dashboard.tab';

/** Last active tab, kept per browser tab so returning from study restores it. */
function restoreTab(isLoggedIn: boolean): Tab {
  try {
    const stored = sessionStorage.getItem(TAB_KEY);
    if (stored === 'favorites' && !isLoggedIn) return 'mine';
    return stored === 'public' || stored === 'favorites' ? stored : 'mine';
  } catch {
    return 'mine';
  }
}

@Component({
  selector: 'app-dashboard',
  imports: [DatePipe, RouterLink, DeckFormModal],
  templateUrl: './dashboard.html',
  styleUrl: './dashboard.css',
})
export class Dashboard {
  private readonly deckService = inject(DeckService);
  private readonly router = inject(Router);
  protected readonly auth = inject(AuthService);

  protected readonly tab = signal<Tab>(restoreTab(this.auth.isLoggedIn()));
  protected readonly loading = signal(true);
  protected readonly error = signal<string | null>(null);

  protected readonly myDecks = signal<Deck[]>([]);
  protected readonly publicDecks = signal<Deck[]>([]);
  protected readonly favoriteDecks = signal<Deck[]>([]);
  protected readonly search = signal('');

  /** Decks with a favorite toggle in flight — the heart is disabled for them. */
  protected readonly togglingFavoriteIds = signal<Set<number>>(new Set());

  /** My/favorites decks are filtered client-side; public decks are filtered server-side (see effect below). */
  protected readonly visibleDecks = computed(() => {
    if (this.tab() === 'public') return this.publicDecks();
    const decks = this.tab() === 'favorites' ? this.favoriteDecks() : this.myDecks();
    const query = this.search().trim().toLowerCase();
    if (!query) return decks;
    return decks.filter(
      (deck) =>
        deck.title.toLowerCase().includes(query) ||
        (deck.category ?? '').toLowerCase().includes(query),
    );
  });

  /** Deck passed into the modal for editing; null = create mode. */
  protected readonly editingDeck = signal<Deck | null>(null);
  protected readonly modalOpen = signal(false);

  /** Decks with a fork request in flight — the button is disabled for them. */
  protected readonly forkingIds = signal<Set<number>>(new Set());

  /** Fork = save a private copy — offered to logged-in users on non-owned decks. */
  protected readonly canFork = (deck: Deck): boolean =>
    this.auth.isLoggedIn() && !this.isOwner(deck);

  private searchTimer: ReturnType<typeof setTimeout> | null = null;

  protected readonly isOwner = (deck: Deck): boolean =>
    this.myDecks().some((mine) => mine.id === deck.id);

  constructor() {
    this.loadDecks();

    // Public tab: debounce server-side search (q matches title/category).
    effect(() => {
      const query = this.search().trim();
      if (this.tab() !== 'public') return;

      if (this.searchTimer !== null) clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => {
        this.deckService.searchPublicDecks(query).subscribe({
          next: (decks) => this.publicDecks.set(decks),
          error: (err: Error) => this.error.set(err.message),
        });
      }, 250);
    });
  }

  protected setTab(tab: Tab): void {
    this.tab.set(tab);
    // Refetch so hearts toggled on other tabs show up in real time.
    if (tab === 'favorites' && this.auth.isLoggedIn()) this.loadFavorites();
    try {
      sessionStorage.setItem(TAB_KEY, tab);
    } catch {
      // sessionStorage unavailable (private mode etc.) — tab just won't persist
    }
  }

  protected openDeck(deckId: number): void {
    void this.router.navigate(['/decks', deckId]);
  }

  protected openCreate(): void {
    this.editingDeck.set(null);
    this.modalOpen.set(true);
  }

  protected openEdit(deck: Deck): void {
    this.editingDeck.set(deck);
    this.modalOpen.set(true);
  }

  /**
   * Fork = save a private, editable copy (all cards copied, source untouched).
   * The copy is unshifted into "my decks" and opened — it is fully
   * owner-editable from that moment. A 404 drops the vanished source deck.
   */
  protected forkDeck(deck: Deck): void {
    if (this.forkingIds().has(deck.id)) return;

    this.forkingIds.update((ids) => new Set(ids).add(deck.id));
    this.deckService.forkDeck(deck.id).subscribe({
      next: (copy) => {
        this.forkingIds.update((ids) => {
          const next = new Set(ids);
          next.delete(deck.id);
          return next;
        });
        this.myDecks.update((decks) => [copy, ...decks]);
        void this.router.navigate(['/decks', copy.id]);
      },
      error: (err: ApiError) => {
        this.forkingIds.update((ids) => {
          const next = new Set(ids);
          next.delete(deck.id);
          return next;
        });
        if (err.status === 404) {
          this.removeDeckEverywhere(deck.id);
          this.error.set('Bộ thẻ không còn tồn tại hoặc đã bị xoá.');
        } else {
          this.error.set(err.message);
        }
      },
    });
  }

  protected saveModal(payload: DeckRequest): void {
    const editing = this.editingDeck();
    const request$ = editing
      ? this.deckService.updateDeck(editing.id, payload)
      : this.deckService.createDeck(payload);

    request$.subscribe({
      next: (deck) => {
        if (editing) {
          this.myDecks.update((decks) => decks.map((d) => (d.id === deck.id ? deck : d)));
        } else {
          this.myDecks.update((decks) => [deck, ...decks]);
        }
      },
      error: (err: Error) => this.error.set(err.message),
    });
  }

  protected deleteDeck(deck: Deck): void {
    if (!confirm(`Xóa bộ thẻ "${deck.title}"? Hành động này không thể hoàn tác.`)) return;

    this.deckService.deleteDeck(deck.id).subscribe({
      next: () =>
        this.myDecks.update((decks) => decks.filter((d) => d.id !== deck.id)),
      error: (err: Error) => this.error.set(err.message),
    });
  }

  /**
   * Heart click on a deck card. The heart is driven by the toggle response
   * (never optimistic) and the change is mirrored into every loaded list.
   * A 404 means the deck was deleted/unpublished while viewing — drop it.
   */
  protected toggleFavorite(deck: Deck, event: MouseEvent): void {
    event.stopPropagation();
    if (this.togglingFavoriteIds().has(deck.id)) return;

    this.togglingFavoriteIds.update((ids) => new Set(ids).add(deck.id));
    this.deckService.toggleFavorite(deck.id).subscribe({
      next: ({ deckId, favorited }) => {
        this.togglingFavoriteIds.update((ids) => {
          const next = new Set(ids);
          next.delete(deckId);
          return next;
        });
        this.applyFavorite(deckId, favorited);
      },
      error: (err: ApiError) => {
        this.togglingFavoriteIds.update((ids) => {
          const next = new Set(ids);
          next.delete(deck.id);
          return next;
        });
        if (err.status === 404) {
          this.removeDeckEverywhere(deck.id);
          this.error.set('Bộ thẻ không còn tồn tại hoặc đã bị xoá.');
        } else {
          this.error.set(err.message);
        }
      },
    });
  }

  private applyFavorite(deckId: number, favorited: boolean): void {
    const patch = (decks: Deck[]) =>
      decks.map((d) => (d.id === deckId ? { ...d, favorited } : d));
    this.myDecks.update(patch);
    this.publicDecks.update(patch);
    if (favorited) {
      this.favoriteDecks.update(patch);
    } else {
      this.favoriteDecks.update((decks) => decks.filter((d) => d.id !== deckId));
    }
  }

  private removeDeckEverywhere(deckId: number): void {
    const drop = (decks: Deck[]) => decks.filter((d) => d.id !== deckId);
    this.myDecks.update(drop);
    this.publicDecks.update(drop);
    this.favoriteDecks.update(drop);
  }

  private loadDecks(): void {
    this.loading.set(true);
    this.error.set(null);

    this.deckService
      .getMyDecks()
      .pipe(finalize(() => this.loading.set(false)))
      .subscribe({
        next: (decks) => this.myDecks.set(decks),
        error: (err: Error) => this.error.set(err.message),
      });

    this.deckService.searchPublicDecks().subscribe({
      next: (decks) => this.publicDecks.set(decks),
      error: (err: Error) => this.error.set(err.message),
    });

    // Eager load so the favorites tab is ready on first click.
    if (this.auth.isLoggedIn()) this.loadFavorites();
  }

  private loadFavorites(): void {
    this.deckService.getFavoriteDecks().subscribe({
      next: (decks) => this.favoriteDecks.set(decks),
      error: () => undefined, // failure must not block the other tabs
    });
  }
}
