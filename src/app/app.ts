import { Component, inject } from '@angular/core';
import { Router, RouterLink, RouterOutlet } from '@angular/router';

import { UserMenu } from './core/components/user-menu/user-menu';
import { AuthService } from './core/services/auth.service';
import { ThemeService } from './core/services/theme.service';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, UserMenu],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App {
  private readonly router = inject(Router);
  protected readonly auth = inject(AuthService);
  // Eager: applies the persisted data-theme before any page renders.
  private readonly theme = inject(ThemeService);

  protected logout(): void {
    this.auth.logout();
    void this.router.navigate(['/login']);
  }
}
