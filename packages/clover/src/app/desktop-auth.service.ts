import { Injectable } from '@angular/core';
import { invoke } from '@tauri-apps/api/core';
import { UserInfo } from './shared/model';
import { CLOVER_URLS } from './shared/clover-urls';

const AUTH_BASE_URL = CLOVER_URLS.auth;
const LOGIN_TRANSACTION_TTL_SECONDS = 300;

interface LoginTransaction {
  transactionId: string;
  deviceCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

interface NativeAuthSession {
  accessToken: string;
  expiresIn: number;
  profile: UserInfo;
}

class DesktopAuthRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'DesktopAuthRequestError';
  }
}

@Injectable({ providedIn: 'root' })
export class DesktopAuthService {
  private accessToken: string | null = null;
  private accessTokenExpiresAt = 0;
  private refreshInProgress?: Promise<UserInfo | null>;
  private authOperationInProgress = false;

  async restoreSession(): Promise<UserInfo | null> {
    if (this.authOperationInProgress) return null;
    if (this.refreshInProgress) return this.refreshInProgress;
    this.refreshInProgress = this.restoreSessionInternal();
    try {
      return await this.refreshInProgress;
    } finally {
      this.refreshInProgress = undefined;
    }
  }

  async refreshProfile(): Promise<UserInfo | null> {
    if (this.authOperationInProgress) return null;
    if (this.accessToken && this.accessTokenExpiresAt > Date.now() + 60_000) {
      try {
        return await this.fetchProfile(this.accessToken);
      } catch (error) {
        if (!(error instanceof DesktopAuthRequestError) || error.status !== 401) {
          throw error;
        }
      }
    }
    return this.restoreSession();
  }

  async beginSignIn(openLoginPage: (url: string) => Promise<void>): Promise<UserInfo> {
    if (this.refreshInProgress) {
      try {
        await this.refreshInProgress;
      } catch (error) {
        console.warn('Could not restore the previous desktop session before sign-in:', error);
      }
    }
    this.authOperationInProgress = true;
    try {
      return await this.beginSignInInternal(openLoginPage);
    } finally {
      this.authOperationInProgress = false;
    }
  }

  private async beginSignInInternal(openLoginPage: (url: string) => Promise<void>): Promise<UserInfo> {
    const verifier = this.createVerifier();
    const challenge = await this.createChallenge(verifier);
    const transaction = await this.request<LoginTransaction>('/api/auth/desktop/transactions', {
      method: 'POST',
      body: JSON.stringify({ codeChallenge: challenge }),
    });

    await openLoginPage(transaction.verificationUri);
    const deadline = Date.now() + Math.min(
      transaction.expiresIn || LOGIN_TRANSACTION_TTL_SECONDS,
      LOGIN_TRANSACTION_TTL_SECONDS,
    ) * 1000;

    while (Date.now() < deadline) {
      await this.delay(Math.max(1, transaction.interval || 2) * 1000);
      let status: { status: string };
      try {
        status = await this.request('/api/auth/desktop/transactions/status', {
          method: 'POST',
          body: JSON.stringify({ deviceCode: transaction.deviceCode }),
        });
      } catch (error) {
        if (error instanceof DesktopAuthRequestError && error.status < 500) throw error;
        continue;
      }

      if (status.status === 'denied') {
        throw new Error('Desktop sign-in was declined.');
      }
      if (status.status === 'expired') {
        throw new Error('Desktop sign-in expired. Please try again.');
      }
      if (status.status === 'consumed') {
        throw new Error('Desktop sign-in transaction has already been used.');
      }
      if (status.status !== 'approved') continue;

      const session = await invoke<NativeAuthSession>('exchange_desktop_auth', {
        deviceCode: transaction.deviceCode,
        codeVerifier: verifier,
      });
      this.setAccessToken(session);
      return session.profile;
    }

    throw new Error('Desktop sign-in expired. Please try again.');
  }

  async signOut(): Promise<void> {
    this.authOperationInProgress = true;
    try {
      if (this.refreshInProgress) {
        try {
          await this.refreshInProgress;
        } catch (error) {
          console.warn('Could not restore the desktop session before logout:', error);
        }
      }
      const activeAccessToken = this.accessTokenExpiresAt > Date.now()
        ? this.accessToken ?? undefined
        : undefined;
      const revoked = await invoke<boolean>('logout_desktop_auth', {
        accessToken: activeAccessToken,
      });
      if (!revoked) {
        throw new Error('Signed out on this device; server revocation will retry when online.');
      }
    } finally {
      this.accessToken = null;
      this.accessTokenExpiresAt = 0;
      this.authOperationInProgress = false;
    }
  }

  private async restoreSessionInternal(): Promise<UserInfo | null> {
    const session = await invoke<NativeAuthSession | null>('restore_desktop_auth');
    if (!session) {
      this.accessToken = null;
      this.accessTokenExpiresAt = 0;
      return null;
    }
    this.setAccessToken(session);
    return session.profile;
  }

  private async fetchProfile(accessToken: string): Promise<UserInfo> {
    return this.request<UserInfo>('/api/auth/profile', {
      method: 'GET',
      accessToken,
    });
  }

  private async request<T>(
    path: string,
    options: {
      method: 'GET' | 'POST';
      body?: string;
      accessToken?: string;
    },
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (options.body) headers['Content-Type'] = 'application/json';
    if (options.accessToken) headers['Authorization'] = `Bearer ${options.accessToken}`;

    const response = await fetch(`${AUTH_BASE_URL}${path}`, {
      method: options.method,
      headers,
      body: options.body,
      credentials: 'omit',
    });
    if (!response.ok) {
      let message = `Authentication request failed (${response.status})`;
      try {
        const data = await response.json() as { message?: string };
        if (data.message) message = data.message;
      } catch {
        // Keep the HTTP status as the surfaced error when no JSON body is present.
      }
      throw new DesktopAuthRequestError(message, response.status);
    }
    return response.json() as Promise<T>;
  }

  private setAccessToken(session: NativeAuthSession): void {
    this.accessToken = session.accessToken;
    this.accessTokenExpiresAt = Date.now() + session.expiresIn * 1000;
  }

  private createVerifier(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    return this.toBase64Url(bytes);
  }

  private async createChallenge(verifier: string): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return this.toBase64Url(new Uint8Array(digest));
  }

  private toBase64Url(bytes: Uint8Array): string {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  private delay(milliseconds: number): Promise<void> {
    return new Promise(resolve => window.setTimeout(resolve, milliseconds));
  }
}
