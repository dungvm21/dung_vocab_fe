import { Injectable, effect, signal } from '@angular/core';

export type Theme = 'dark' | 'light';

const THEME_KEY = 'quizlet_fe.theme';

/**
 * App-wide background theme. Dark is the default; the user's choice is
 * persisted in localStorage and applied as data-theme on <html>, which the
 * CSS token overrides in styles.css react to.
 */
@Injectable({ providedIn: 'root' })
export class ThemeService {
  readonly theme = signal<Theme>(this.restore());

  constructor() {
    effect(() => {
      document.documentElement.setAttribute('data-theme', this.theme());
      try {
        localStorage.setItem(THEME_KEY, this.theme());
      } catch {
        // localStorage unavailable (private mode) — theme just won't persist
      }
    });
  }

  toggle(): void {
    this.theme.update((t) => (t === 'dark' ? 'light' : 'dark'));
  }

  private restore(): Theme {
    try {
      return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark';
    } catch {
      return 'dark';
    }
  }
}
