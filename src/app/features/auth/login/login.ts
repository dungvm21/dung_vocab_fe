import {
  afterNextRender,
  Component,
  ElementRef,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';

import { environment } from '../../../../environments/environment';
import { ApiError } from '../../../core/interceptors/auth.interceptor';
import { AuthService } from '../../../core/services/auth.service';
import { ThemeService } from '../../../core/services/theme.service';

/** Minimal shape of the Google Identity Services (GIS) script global. */
declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize(config: {
            client_id: string;
            callback: (response: { credential?: string }) => void;
          }): void;
          renderButton(
            parent: HTMLElement,
            options: {
              type?: string;
              theme?: string;
              size?: string;
              text?: string;
              shape?: string;
              width?: number;
            },
          ): void;
        };
      };
    };
  }
}

@Component({
  selector: 'app-login',
  imports: [ReactiveFormsModule, RouterLink],
  templateUrl: './login.html',
  styleUrl: './login.css',
})
export class Login {
  private readonly fb = inject(FormBuilder);
  private readonly auth = inject(AuthService);
  private readonly themeService = inject(ThemeService);
  private readonly router = inject(Router);

  protected readonly submitting = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly googleSubmitting = signal(false);
  protected readonly googleError = signal<string | null>(null);

  private readonly googleBtn = viewChild<ElementRef<HTMLDivElement>>('googleBtn');

  protected readonly form = this.fb.nonNullable.group({
    usernameOrEmail: ['', [Validators.required]],
    password: ['', [Validators.required]],
  });

  constructor() {
    // GIS script loads async — the button is rendered only once the view exists.
    afterNextRender(() => this.renderGoogleButton());
  }

  protected submit(): void {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    this.submitting.set(true);
    this.error.set(null);

    this.auth.login(this.form.getRawValue()).subscribe({
      next: () => void this.router.navigate(['/dashboard']),
      error: (err: Error) => {
        this.error.set(err.message);
        this.submitting.set(false);
      },
    });
  }

  private renderGoogleButton(): void {
    const container = this.googleBtn()?.nativeElement;
    const gsi = window.google?.accounts?.id;
    // No client id configured or script blocked — hide the button entirely.
    if (!container || !gsi || !environment.googleClientId) return;

    gsi.initialize({
      client_id: environment.googleClientId,
      callback: (response) => this.handleGoogleCredential(response.credential),
    });
    gsi.renderButton(container, {
      // Match the Google button chrome to the current app theme.
      theme: this.themeService.theme() === 'light' ? 'outline' : 'filled_black',
      size: 'large',
      text: 'continue_with',
      shape: 'pill',
      width: container.clientWidth || undefined,
    });
  }

  private handleGoogleCredential(credential: string | undefined): void {
    if (!credential) {
      this.googleError.set('Đăng nhập Google thất bại. Vui lòng thử lại.');
      return;
    }

    this.googleSubmitting.set(true);
    this.googleError.set(null);

    this.auth.loginWithGoogle(credential).subscribe({
      next: () => void this.router.navigate(['/dashboard']),
      error: (err: ApiError) => {
        this.googleSubmitting.set(false);
        if (err.status === 409) {
          // Google email belongs to an existing password account — route to
          // the password form, prefilled, per the backend contract.
          const email = this.emailFromIdToken(credential);
          if (email) this.form.controls.usernameOrEmail.setValue(email);
          this.googleError.set(
            'Email này đã được đăng ký bằng mật khẩu. Vui lòng đăng nhập bằng mật khẩu.',
          );
          return;
        }
        // 401 = any verification failure, deliberately no detail (no oracle).
        this.googleError.set('Đăng nhập Google thất bại. Vui lòng thử lại.');
      },
    });
  }

  /** UX-only: reads the email claim for the 409 prefill. No verification — the backend already verified the token. */
  private emailFromIdToken(idToken: string): string | null {
    try {
      const part = idToken.split('.')[1];
      if (!part) return null;
      const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
      const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
      const payload = JSON.parse(atob(padded)) as { email?: unknown };
      return typeof payload.email === 'string' ? payload.email : null;
    } catch {
      return null;
    }
  }
}
