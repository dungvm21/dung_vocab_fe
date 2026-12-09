import { UpperCasePipe } from '@angular/common';
import { Component, ElementRef, inject, signal, viewChild } from '@angular/core';
import { NavigationEnd, Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { filter } from 'rxjs';

import { AuthService } from '../../services/auth.service';
import { ThemeService } from '../../services/theme.service';

/**
 * Header account chip that opens a settings popover. Currently exposes the
 * Light/Dark background toggle; add more sections to user-menu.html later —
 * the open/close plumbing (outside click, Escape, route change) is generic.
 */
@Component({
  selector: 'app-user-menu',
  imports: [UpperCasePipe],
  templateUrl: './user-menu.html',
  host: {
    '(document:click)': 'onDocumentClick($event)',
    '(document:keydown.escape)': 'close()',
  },
})
export class UserMenu {
  protected readonly auth = inject(AuthService);
  protected readonly theme = inject(ThemeService);
  private readonly router = inject(Router);

  protected readonly open = signal(false);
  private readonly root = viewChild.required<ElementRef<HTMLDivElement>>('root');

  constructor() {
    // Close on navigation so the menu never lingers over a new page.
    this.router.events
      .pipe(
        filter((e) => e instanceof NavigationEnd),
        takeUntilDestroyed(),
      )
      .subscribe(() => this.open.set(false));
  }

  protected toggle(event: MouseEvent): void {
    event.stopPropagation();
    this.open.update((v) => !v);
  }

  protected onDocumentClick(event: MouseEvent): void {
    if (this.open() && !this.root().nativeElement.contains(event.target as Node)) {
      this.open.set(false);
    }
  }

  protected close(): void {
    this.open.set(false);
  }
}
